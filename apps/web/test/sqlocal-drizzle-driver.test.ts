import {
  DATABASE_INIT_STATEMENTS,
  databaseSchema,
  initializeDatabase,
} from "@basilisk/core";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { SQLocalDrizzle } from "sqlocal/drizzle";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  adaptSQLocalDrizzleDrivers,
  normalizeGetRows,
} from "../src/worker/drizzleDriver";

async function createInMemorySQLocal(): Promise<SQLocalDrizzle> {
  let resolveConnect!: () => void;
  const connected = new Promise<void>((resolve) => {
    resolveConnect = resolve;
  });

  const sqlocal = new SQLocalDrizzle({
    databasePath: ":memory:",
    onInit: (sql) =>
      DATABASE_INIT_STATEMENTS.map((statement) => sql(statement)),
    onConnect: () => {
      resolveConnect();
    },
  });

  await connected;
  return sqlocal;
}

describe("adaptSQLocalDrizzleDrivers", () => {
  const originalBuffer = globalThis.Buffer;
  const activeClients: SQLocalDrizzle[] = [];

  async function openClient(): Promise<SQLocalDrizzle> {
    const client = await createInMemorySQLocal();
    activeClients.push(client);
    return client;
  }

  beforeEach(() => {
    (globalThis as { Buffer?: typeof Buffer }).Buffer = undefined;
  });

  afterEach(async () => {
    globalThis.Buffer = originalBuffer;
    while (activeClients.length > 0) {
      const client = activeClients.pop();
      await client?.destroy();
    }
  });

  it("reproduces the unadapted SQLocal + drizzle-orm empty get() blob crash", async () => {
    const sqlocal = await openClient();
    const unadaptedDb = drizzle(sqlocal.driver, sqlocal.batchDriver, {
      schema: databaseSchema,
    });

    await expect(unadaptedDb.query.identity.findFirst()).rejects.toThrow(
      "Unsupported blob value from SQLite driver: undefined",
    );
  });

  it("returns undefined for 0-row findFirst() and .get() queries on tables with blob columns", async () => {
    const sqlocal = await openClient();
    const { driver, batchDriver } = adaptSQLocalDrizzleDrivers(sqlocal);
    const db = drizzle(driver, batchDriver, {
      schema: databaseSchema,
    });
    await initializeDatabase(db);

    expect(await db.query.identity.findFirst()).toBeUndefined();

    expect(
      await db
        .select()
        .from(databaseSchema.profiles)
        .where(eq(databaseSchema.profiles.id, "missing-peer"))
        .get(),
    ).toBeUndefined();

    expect(
      await db.query.chats.findFirst({
        where: and(
          eq(databaseSchema.chats.id, "missing-private-chat"),
          eq(databaseSchema.chats.isGroup, false),
        ),
        with: {
          chatParticipants: {
            columns: { userId: true },
          },
        },
      }),
    ).toBeUndefined();

    expect(
      await db.query.chats.findFirst({
        where: and(
          eq(databaseSchema.chats.id, "missing-group-chat"),
          eq(databaseSchema.chats.isGroup, true),
        ),
        with: {
          chatParticipants: {
            columns: { userId: true },
          },
        },
      }),
    ).toBeUndefined();
  });

  it("round-trips populated and nullable blob rows across single and batched queries", async () => {
    const sqlocal = await openClient();
    const { driver, batchDriver } = adaptSQLocalDrizzleDrivers(sqlocal);
    const db = drizzle(driver, batchDriver, {
      schema: databaseSchema,
    });
    await initializeDatabase(db);

    const seed = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
    await db.insert(databaseSchema.identity).values({ id: 0, seed });
    const identityRow = await db.query.identity.findFirst();
    expect(identityRow).toEqual({ id: 0, seed });
    expect(identityRow?.seed.constructor).toBe(Uint8Array);

    const avatar = new Uint8Array([137, 80, 78, 71]);
    await db.insert(databaseSchema.profiles).values([
      { id: "peer-with-avatar", name: "Alice", avatar },
      { id: "peer-no-avatar", name: null, avatar: null },
    ]);

    const alice = await db
      .select()
      .from(databaseSchema.profiles)
      .where(eq(databaseSchema.profiles.id, "peer-with-avatar"))
      .get();
    expect(alice).toEqual({
      id: "peer-with-avatar",
      name: "Alice",
      avatar,
    });
    expect(alice?.avatar?.constructor).toBe(Uint8Array);

    const anon = await db
      .select()
      .from(databaseSchema.profiles)
      .where(eq(databaseSchema.profiles.id, "peer-no-avatar"))
      .get();
    expect(anon).toEqual({
      id: "peer-no-avatar",
      name: null,
      avatar: null,
    });

    const groupImage = new Uint8Array([10, 20, 30, 40]);
    const [[savedGroup], savedParticipants] = await db.batch([
      db
        .insert(databaseSchema.chats)
        .values({
          id: "group-1",
          isGroup: true,
          name: "Basilisk Devs",
          image: groupImage,
        })
        .returning(),
      db
        .insert(databaseSchema.chatParticipants)
        .values([
          { chatId: "group-1", userId: "peer-with-avatar" },
          { chatId: "group-1", userId: "peer-no-avatar" },
        ])
        .returning(),
    ]);

    expect(savedGroup).toEqual({
      id: "group-1",
      isGroup: true,
      name: "Basilisk Devs",
      image: groupImage,
    });
    expect(savedParticipants).toHaveLength(2);

    const [batchedFoundIdentity, batchedMissingChat, batchedFoundGroup] =
      await db.batch([
        db.query.identity.findFirst(),
        db.query.chats.findFirst({
          where: eq(databaseSchema.chats.id, "does-not-exist"),
        }),
        db.query.chats.findFirst({
          where: eq(databaseSchema.chats.id, "group-1"),
          with: {
            chatParticipants: {
              columns: { userId: true },
            },
          },
        }),
      ]);

    expect(batchedFoundIdentity).toEqual({ id: 0, seed });
    expect(batchedMissingChat).toBeUndefined();
    expect(batchedFoundGroup).toMatchObject({
      id: "group-1",
      isGroup: true,
      name: "Basilisk Devs",
      image: groupImage,
    });
    expect(
      batchedFoundGroup?.chatParticipants.map((p) => p.userId).sort(),
    ).toEqual(["peer-no-avatar", "peer-with-avatar"]);
  });

  it("normalizes all empty and nested get() row shapes", () => {
    const seed = new Uint8Array([1, 2, 3]);
    expect(normalizeGetRows(undefined)).toBeUndefined();
    expect(normalizeGetRows(null)).toBeUndefined();
    expect(normalizeGetRows([])).toBeUndefined();
    expect(normalizeGetRows([[]])).toBeUndefined();
    expect(normalizeGetRows([0, seed])).toEqual([0, seed]);
    expect(normalizeGetRows([[0, seed]])).toEqual([0, seed]);
  });
});
