# Issue tracker: GitHub

Issues and specs live in [GitHub Issues for rawmnr/lemma](https://github.com/rawmnr/lemma/issues). Use the `gh` CLI. Before the first write in a session, check `gh repo view --json nameWithOwner`; in a fork, `gh` can default to the upstream repository. Use `--repo rawmnr/lemma` on issue commands if the inferred target differs.

## Conventions

- **Create**: `gh issue create --title "..." --body "..."`. Use `--body-file` for long or multiline bodies.
- **Read**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List**: `gh issue list --state open --json number,title,body,labels,comments`; use `--label` and `--state` as needed.
- **Sub-issues**: `gh issue create --parent <parent> ...` or `gh issue edit <parent> --add-sub-issue <child>` (`gh` 2.94+). On older versions, use `gh api --method POST repos/rawmnr/lemma/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`. If sub-issues are unavailable, put `Part of #<parent>` at the top of the child body.
- **Blocking**: Use GitHub's native issue dependencies: `gh issue create --blocked-by <n>,<n> ...` or `gh issue edit <child> --add-blocked-by <blocker>` (`gh` 2.94+). On older versions, use `gh api --method POST repos/rawmnr/lemma/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`. Query an issue's numeric database ID with `gh api repos/rawmnr/lemma/issues/<n> --jq .id`; do not use the issue number or node ID. If dependencies are unavailable, put `Blocked by: #<n>, #<n>` at the top of the body.
- **Open blockers**: `gh api repos/rawmnr/lemma/issues/<n> --jq .issue_dependencies_summary.blocked_by`. An issue is unblocked when every blocker is closed.
- **Comment**: `gh issue comment <number> --body "..."`.
- **Apply or remove labels**: `gh issue edit <number> --add-label "..."` or `--remove-label "..."`.
- **Close**: Post the explanation with `gh issue comment`, then run `gh issue close <number>`. Closing with `--comment` can drop the comment if the issue is already closed.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When enabled, PRs use the same labels and states. Read a PR with `gh pr view <number>`, `gh pr view <number> --comments`, and `gh pr diff <number>`. List external PRs with `gh api --paginate 'repos/rawmnr/lemma/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number,title,author: .user.login,author_association,labels: [.labels[].name]}'`. Use `gh pr comment`, `gh pr edit`, and `gh pr close` for updates. GitHub shares issue and PR numbers; when PR triage is enabled, resolve a bare number with `gh pr view` first, then `gh issue view`.

## Skill operations

- **Publish to the issue tracker**: Create a GitHub issue.
- **Fetch the relevant ticket**: Read the GitHub issue using the command above.

## Wayfinding operations

- **Map**: Create an issue labeled `wayfinder:map` with Notes, Decisions-so-far, and Fog sections.
- **Child ticket**: Link the issue as a sub-issue and apply `wayfinder:<type>` (`research`, `prototype`, `grilling`, or `task`). If sub-issues are unavailable, add the child to a task list on the map and put `Part of #<map>` in the child body.
- **Frontier**: In map order, find open children with no assignee and no open blocker: `gh api --paginate repos/rawmnr/lemma/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | .number'`. Without sub-issues, read the map's task list and check the children's assignees and blockers.
- **Claim**: `gh issue edit <n> --add-assignee @me`.
- **Resolve**: Comment with the answer, close the child issue, then append a short decision and link to the map's Decisions-so-far section.
