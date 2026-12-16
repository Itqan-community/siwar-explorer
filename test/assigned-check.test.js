import { test } from "node:test";
import assert from "node:assert/strict";
import check from "../.github/scripts/assigned-check.js";

const REPO = "Itqan-community/siwar-explorer";
const issue = (number, logins, repo = REPO) => ({
  number,
  repository: { nameWithOwner: repo },
  assignees: { nodes: logins.map((login) => ({ login })) },
});

async function run({ issues = [], permission = "read", type = "User", comments = [] } = {}) {
  const out = { failed: null, posted: [] };
  const github = {
    graphql: async () => ({ repository: { pullRequest: { closingIssuesReferences: { nodes: issues } } } }),
    paginate: async () => comments,
    rest: {
      repos: { getCollaboratorPermissionLevel: async () => ({ data: { permission } }) },
      issues: { listComments: {}, createComment: async (c) => out.posted.push(c.body) },
    },
  };
  const context = {
    repo: { owner: "Itqan-community", repo: "siwar-explorer" },
    payload: { pull_request: { number: 40, user: { login: "Sara", type } } },
  };
  await check({ github, context, core: { setFailed: (m) => (out.failed = m) } });
  return out;
}

test("check_AuthorAssignedToLinkedIssue_Passes", async () => {
  const r = await run({ issues: [issue(3, ["sara"])] });
  assert.equal(r.failed, null);
  assert.equal(r.posted.length, 0);
});
test("check_NoLinkedIssue_FailsAndComments", async () => {
  const r = await run();
  assert.match(r.failed, /Closes #/);
  assert.equal(r.posted.length, 1);
});
test("check_IssueAssignedToSomeoneElseOrNobody_Fails", async () => {
  for (const who of [["omar"], []]) assert.match((await run({ issues: [issue(3, who)] })).failed, /#3/);
});
test("check_AlsoClosesSomeoneElsesIssue_Fails", async () => {
  const r = await run({ issues: [issue(3, ["Sara"]), issue(5, ["omar"])] });
  assert.match(r.failed, /#5/);
});
test("check_IssueFromAnotherRepo_DoesNotCount", async () => {
  const r = await run({ issues: [issue(3, ["Sara"], "sara/fork")] });
  assert.ok(r.failed);
});
test("check_MaintainerOrBot_Exempt", async () => {
  assert.equal((await run({ permission: "write" })).failed, null);
  assert.equal((await run({ permission: "admin" })).failed, null);
  assert.equal((await run({ type: "Bot" })).failed, null);
});
test("check_AlreadyCommented_FailsWithoutCommentingAgain", async () => {
  const r = await run({ comments: [{ body: "<!-- assigned-check --> x", user: { type: "Bot" } }] });
  assert.ok(r.failed);
  assert.equal(r.posted.length, 0);
});
