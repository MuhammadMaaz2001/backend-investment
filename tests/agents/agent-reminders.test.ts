import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { runAgentDailyPass, runAgentReminders } from "../../src/agents/passes";
import { agentApi, createAgent } from "../factories/agents";

// Reminders: the daily agent pass raises an in-app agent.reminder_due notice (the agent's bell only, no email) for each open note whose remindOn
// is today in UTC - at most once per note per date, and again on a new day if the reminder is moved. The notice never carries the note's text.

const DAY = 86_400_000;
const today = () => new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
const day = (offset: number) => new Date(today().getTime() + offset * DAY).toISOString().slice(0, 10);
const reminders = (userId?: string) => prisma.notification.findMany({ where: { type: "agent.reminder_due", ...(userId ? { userId } : {}) }, orderBy: { createdAt: "asc" } });

async function note(agent: Awaited<ReturnType<typeof createAgent>>, body: string, remindOn?: string, done = false) {
  const made = await agentApi(agent).post("/notes", { body, ...(remindOn ? { remindOn } : {}) });
  expect(made.status).toBe(201);
  if (done) await agentApi(agent).patch(`/notes/${made.body.note.id}`, { done: true });
  return made.body.note.id as string;
}

describe("the daily reminder", () => {
  it("tells each agent, in the bell only, about each open note due today - once - and nothing about the rest", async () => {
    const agent = await createAgent();
    const other = await createAgent();
    const dueToday = await note(agent, "Private: ring Carlos about his paperwork", day(0));
    await note(agent, "Done already", day(0), true);
    await note(agent, "Overdue", day(-2));
    await note(agent, "Upcoming", day(3));
    await note(agent, "No reminder");
    const theirs = await note(other, "Theirs, due today", day(0));

    expect(await runAgentReminders(today())).toBe(2);
    const mine = await reminders(agent.user.id);
    expect(mine.map((n) => [n.channel, n.payload])).toEqual([["in_app", { noteId: dueToday }]]); // no email
    expect((await reminders(other.user.id)).map((n) => n.payload)).toEqual([{ noteId: theirs }]);
    expect((await prisma.agentNote.findUniqueOrThrow({ where: { id: dueToday } })).remindedOn!.toISOString().slice(0, 10)).toBe(day(0));

    // Again the same day (a second run, or the job retried): nothing more.
    expect(await runAgentReminders(today())).toBe(0);
    expect(await reminders()).toHaveLength(2);

    // In the bell: plain words, a link to the note, and never the note's own text.
    const bell = await request(app).get("/agent/notifications").set(agent.headers);
    const item = bell.body.items.find((i: { type: string }) => i.type === "agent.reminder_due");
    expect(item).toMatchObject({ link: { type: "note", id: dueToday }, read: false });
    expect(JSON.stringify(item)).not.toContain("Carlos");
  });

  it("a reminder moved to another day is raised again on that day; a note done before its day is not", async () => {
    const agent = await createAgent();
    const id = await note(agent, "Move me", day(0));
    const doneLater = await note(agent, "Done before tomorrow", day(1));
    expect(await runAgentReminders(today())).toBe(1);

    expect((await agentApi(agent).patch(`/notes/${id}`, { remindOn: day(1) })).status).toBe(200);
    await agentApi(agent).patch(`/notes/${doneLater}`, { done: true });
    const tomorrow = new Date(today().getTime() + DAY);
    expect(await runAgentReminders(tomorrow)).toBe(1);
    expect((await reminders(agent.user.id)).map((n) => n.payload)).toEqual([{ noteId: id }, { noteId: id }]);
    expect(await runAgentReminders(tomorrow)).toBe(0);
  });

  it("an agent who is no longer active is not told", async () => {
    const agent = await createAgent();
    await note(agent, "Due today", day(0));
    await prisma.user.update({ where: { id: agent.user.id }, data: { status: "inactive" } });
    expect(await runAgentReminders(today())).toBe(0);
    expect(await reminders()).toHaveLength(0);
  });

  it("is part of the daily agent pass", async () => {
    const agent = await createAgent();
    await note(agent, "Due today", day(0));
    expect((await runAgentDailyPass(today())).remindersRaised).toBe(1);
  });
});
