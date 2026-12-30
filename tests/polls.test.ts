import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `poll_${runId}_${suffix}@example.com`;
  const username = `pl${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `poll-${runId}-${suffix}`,
      `Poller ${suffix}`,
      email,
      username,
      `https://example.com/${suffix}.png`,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

describe("Polls & Voting API", () => {
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let dave: TestUser;
  let blockedUser: TestUser;
  let validationUser: TestUser;

  beforeAll(async () => {
    await initializeDatabaseSchema();
    alice = await createUser("alice");
    bob = await createUser("bob");
    carol = await createUser("carol");
    dave = await createUser("dave");
    blockedUser = await createUser("blocked");
    validationUser = await createUser("val");

    // alice blocks blockedUser
    const [one, two] = [alice.id, blockedUser.id].sort();
    await pool.query(
      `INSERT INTO user_relationships
         (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
       VALUES ($1, $2, $3, 'blocked', $4, $4)
       ON CONFLICT (pair_key) DO NOTHING`,
      [`${one}:${two}`, one, two, alice.id]
    );
  });

  afterAll(async () => {
    if (createdStatusIds.length > 0) {
      await pool.query("DELETE FROM user_statuses WHERE id = ANY($1::uuid[])", [
        createdStatusIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUserIds,
      ]);
    }
    await closeDatabasePool();
  });

  it("verifies poll tables and constraints exist", async () => {
    const tablesRes = await pool.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN ('polls', 'poll_options', 'poll_votes')`
    );
    expect(tablesRes.rows.map((r) => r.table_name).sort()).toEqual([
      "poll_options",
      "poll_votes",
      "polls",
    ]);
  });

  it("rejects unauthenticated requests", async () => {
    const res = await request(app).post("/api/polls").send({
      question: "Best language?",
      options: ["TypeScript", "Rust"],
      durationHours: 24,
    });
    expect(res.status).toBe(401);
  });

  it("validates poll creation inputs (question length, option length, 2-4 options, duration)", async () => {
    const tooFew = await request(app)
      .post("/api/polls")
      .set(auth(validationUser))
      .send({
        question: "Only one option?",
        options: ["Yes"],
        durationHours: 24,
      });
    expect(tooFew.status).toBe(400);

    const tooMany = await request(app)
      .post("/api/polls")
      .set(auth(validationUser))
      .send({
        question: "Too many options?",
        options: ["1", "2", "3", "4", "5"],
        durationHours: 24,
      });
    expect(tooMany.status).toBe(400);

    const longQuestion = await request(app)
      .post("/api/polls")
      .set(auth(validationUser))
      .send({
        question: "Q".repeat(201),
        options: ["A", "B"],
        durationHours: 24,
      });
    expect(longQuestion.status).toBe(400);

    const longOption = await request(app)
      .post("/api/polls")
      .set(auth(validationUser))
      .send({
        question: "Valid question?",
        options: ["A".repeat(81), "B"],
        durationHours: 24,
      });
    expect(longOption.status).toBe(400);

    const badDuration = await request(app)
      .post("/api/polls")
      .set(auth(validationUser))
      .send({
        question: "Valid question?",
        options: ["A", "B"],
        durationHours: 48,
      });
    expect(badDuration.status).toBe(400);
  });

  it("creates a poll, fetches details/results, votes, prevents duplicate votes, and hydrates Home Feed", async () => {
    const createRes = await request(app)
      .post("/api/polls")
      .set(auth(alice))
      .send({
        question: "Which QMeet feature is your favorite?",
        options: ["Polls", "Reels", "Audio", "Chat"],
        durationHours: 72,
      });

    expect(createRes.status).toBe(201);
    const status = createRes.body.data;
    createdStatusIds.push(status.id);

    expect(status.type).toBe("poll");
    expect(status.poll).toBeTruthy();
    expect(status.poll.question).toBe("Which QMeet feature is your favorite?");
    expect(status.poll.options).toHaveLength(4);
    expect(status.poll.totalVotes).toBe(0);
    expect(status.poll.hasVoted).toBe(false);

    const pollId = status.poll.id;
    const opt0 = status.poll.options[0].id;
    const opt1 = status.poll.options[1].id;

    // Fetch poll details
    const getRes = await request(app)
      .get(`/api/polls/${pollId}`)
      .set(auth(bob));
    expect(getRes.status).toBe(200);
    expect(getRes.body.data.id).toBe(pollId);

    // Invalid option ID (non-existent UUID)
    const badOptRes = await request(app)
      .post(`/api/polls/${pollId}/vote`)
      .set(auth(bob))
      .send({ optionId: "99999999-9999-4999-8999-999999999999" });
    expect(badOptRes.status).toBe(404);

    // Valid vote by bob
    const vote1 = await request(app)
      .post(`/api/polls/${pollId}/vote`)
      .set(auth(bob))
      .send({ optionId: opt0 });
    expect(vote1.status).toBe(200);
    expect(vote1.body.data.totalVotes).toBe(1);
    expect(vote1.body.data.hasVoted).toBe(true);
    expect(vote1.body.data.userVotedOptionId).toBe(opt0);
    expect(vote1.body.data.options[0].voteCount).toBe(1);
    expect(vote1.body.data.options[0].percentage).toBe(100);

    // Duplicate vote by bob must be rejected
    const dupVote = await request(app)
      .post(`/api/polls/${pollId}/vote`)
      .set(auth(bob))
      .send({ optionId: opt1 });
    expect(dupVote.status).toBe(409);

    // Valid vote by carol on opt1 -> 50% / 50%
    const vote2 = await request(app)
      .post(`/api/polls/${pollId}/vote`)
      .set(auth(carol))
      .send({ optionId: opt1 });
    expect(vote2.status).toBe(200);
    expect(vote2.body.data.totalVotes).toBe(2);
    expect(vote2.body.data.options[0].percentage).toBe(50);
    expect(vote2.body.data.options[1].percentage).toBe(50);

    // Fetch results endpoint
    const resultsRes = await request(app)
      .get(`/api/polls/${pollId}/results`)
      .set(auth(alice));
    expect(resultsRes.status).toBe(200);
    expect(resultsRes.body.data.totalVotes).toBe(2);
    expect(resultsRes.body.data.hasVoted).toBe(false);

    // Blocked user cannot access or vote on poll
    const blockedGet = await request(app)
      .get(`/api/polls/${pollId}`)
      .set(auth(blockedUser));
    expect(blockedGet.status).toBe(404);

    const blockedVote = await request(app)
      .post(`/api/polls/${pollId}/vote`)
      .set(auth(blockedUser))
      .send({ optionId: opt0 });
    expect(blockedVote.status).toBe(404);

    // Hydrated in Home Feed for carol
    const feedRes = await request(app)
      .get("/api/feed?limit=20")
      .set(auth(carol));
    expect(feedRes.status).toBe(200);
    const feedPoll = feedRes.body.data.items.find(
      (item: { id: string }) => item.id === status.id
    );
    expect(feedPoll).toBeTruthy();
    expect(feedPoll.poll.totalVotes).toBe(2);
    expect(feedPoll.poll.hasVoted).toBe(true);
    expect(feedPoll.poll.userVotedOptionId).toBe(opt1);
  });

  it("prevents voting on expired polls", async () => {
    const createRes = await request(app)
      .post("/api/polls")
      .set(auth(alice))
      .send({
        question: "Expired poll test",
        options: ["Yes", "No"],
        durationHours: 1,
      });
    expect(createRes.status).toBe(201);
    const status = createRes.body.data;
    createdStatusIds.push(status.id);

    // Force expire in DB
    await pool.query(
      `UPDATE polls SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [status.poll.id]
    );

    const voteRes = await request(app)
      .post(`/api/polls/${status.poll.id}/vote`)
      .set(auth(bob))
      .send({ optionId: status.poll.options[0].id });
    expect(voteRes.status).toBe(400);
    expect(voteRes.body.error.code).toBe("POLL_EXPIRED");
  });

  it("only allows poll creator to close poll and prevents voting afterward", async () => {
    const createRes = await request(app)
      .post("/api/polls")
      .set(auth(alice))
      .send({
        question: "Close authorization test",
        options: ["Option A", "Option B"],
        durationHours: 24,
      });
    expect(createRes.status).toBe(201);
    const status = createRes.body.data;
    createdStatusIds.push(status.id);

    // Non-creator cannot close
    const forbiddenClose = await request(app)
      .post(`/api/polls/${status.poll.id}/close`)
      .set(auth(bob));
    expect(forbiddenClose.status).toBe(403);

    // Creator closes poll
    const closeRes = await request(app)
      .post(`/api/polls/${status.poll.id}/close`)
      .set(auth(alice));
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.data.isClosed).toBe(true);
    expect(closeRes.body.data.closedAt).toBeTruthy();

    // Voting on closed poll fails
    const voteAfterClose = await request(app)
      .post(`/api/polls/${status.poll.id}/vote`)
      .set(auth(bob))
      .send({ optionId: status.poll.options[0].id });
    expect(voteAfterClose.status).toBe(400);
    expect(voteAfterClose.body.error.code).toBe("POLL_CLOSED");
  });

  it("handles concurrent votes atomically without duplicate votes or lost counts", async () => {
    const createRes = await request(app)
      .post("/api/polls")
      .set(auth(alice))
      .send({
        question: "Concurrency test",
        options: ["Fast", "Reliable"],
        durationHours: 24,
      });
    expect(createRes.status).toBe(201);
    const status = createRes.body.data;
    createdStatusIds.push(status.id);

    const pollId = status.poll.id;
    const opt0 = status.poll.options[0].id;
    const opt1 = status.poll.options[1].id;

    // 5 concurrent vote attempts by the SAME user (bob) -> only 1 should succeed
    const sameUserAttempts = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app)
          .post(`/api/polls/${pollId}/vote`)
          .set(auth(bob))
          .send({ optionId: opt0 })
      )
    );
    const sameUserSuccesses = sameUserAttempts.filter((r) => r.status === 200);
    const sameUserConflicts = sameUserAttempts.filter((r) => r.status === 409);
    expect(sameUserSuccesses).toHaveLength(1);
    expect(sameUserConflicts).toHaveLength(4);

    // Concurrent votes by distinct users (carol and dave)
    const distinctVotes = await Promise.all([
      request(app)
        .post(`/api/polls/${pollId}/vote`)
        .set(auth(carol))
        .send({ optionId: opt1 }),
      request(app)
        .post(`/api/polls/${pollId}/vote`)
        .set(auth(dave))
        .send({ optionId: opt0 }),
    ]);
    expect(distinctVotes.every((r) => r.status === 200)).toBe(true);

    const resultsRes = await request(app)
      .get(`/api/polls/${pollId}/results`)
      .set(auth(alice));
    expect(resultsRes.status).toBe(200);
    expect(resultsRes.body.data.totalVotes).toBe(3);
    expect(resultsRes.body.data.options[0].voteCount).toBe(2);
    expect(resultsRes.body.data.options[1].voteCount).toBe(1);
  });
});
