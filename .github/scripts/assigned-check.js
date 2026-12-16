// A PR from a non-maintainer must close an issue that is assigned to its author.
const QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 20) {
        nodes { number repository { nameWithOwner } assignees(first: 10) { nodes { login } } }
      }
    }
  }
}`;

export default async function check({ github, context, core }) {
  const { owner, repo } = context.repo;
  const { number, user } = context.payload.pull_request;
  if (user.type === "Bot") return;
  const { data } = await github.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username: user.login });
  if (data.permission === "admin" || data.permission === "write") return;

  const res = await github.graphql(QUERY, { owner, repo, number });
  const same = `${owner}/${repo}`.toLowerCase();
  const issues = res.repository.pullRequest.closingIssuesReferences.nodes.filter(
    (i) => i.repository.nameWithOwner.toLowerCase() === same,
  );
  const me = user.login.toLowerCase();
  const others = issues.filter((i) => !i.assignees.nodes.some((a) => a.login.toLowerCase() === me));
  if (issues.length && !others.length) return;

  const problem = issues.length
    ? `${others.map((i) => "#" + i.number).join(", ")} is not assigned to @${user.login}.`
    : "No issue is linked. Add `Closes #<number>` to the description.";
  core.setFailed(`${problem} Comment on the issue, wait until a maintainer assigns it to you, then link it with "Closes #<number>". See CONTRIBUTING.md.`);
}
