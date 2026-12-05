# Step 00: Readiness Check — My Results

Learner notes for [Step 00: Are You Ready? Readiness Check](./README.md). `README.md` belongs to the bootcamp and was not edited.

Date: 2026-12-01

## Tool versions

| Tool | Version |
| --- | --- |
| Node.js | v24.21.0 |
| npm | 11.0.0 |
| Git | 2.47.0.windows.2 |
| Wrangler | 4.169.1, verified with `npx wrangler --version` |

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes — the fork and the local clone are set up, reading diffs has been practised, and the commit, tag `step-00-done` and push are now done in GitHub Desktop | Fork and local clone set up; diff reading practised; commit, tag and push completed. |
| 2. The terminal | Yes — the environment variable test was completed: the variable was available in the current terminal and absent in a new terminal | Not needed — test passed |
| 3. Reading TypeScript | Yes — understood that Zod `.int()` rejects decimal quantities | Not needed — test passed |
| 4. HTTP, JSON and APIs | Yes — correctly answered the 404 status, the Bearer authentication header, `await fetch()` and `res.ok` questions | Not needed — test passed |
| 5. SQL basics | Yes — understood `JOIN`, `WHERE`, `GROUP BY` and `SUM` | Not needed — test passed |
| 6. Keeping secrets safe | Yes — understands revoking/rotating a key after a leak, `.gitignore`, and keeping secrets out of Git | Not needed — test passed |
| 7. Working with Claude in a Claude project | **No — the official Claude test is not completed.** OpenCode Desktop was assessed as an alternative: it loaded the repository instructions (`AGENTS.md` via `CLAUDE.md`), but its skills are not registered in its active skill registry and its Git operations are not hard-blocked, so Git stays under manual GitHub Desktop control. The official Claude test must still be taken before it can be marked as passed | Official Claude project test not completed. OpenCode Desktop used as an alternative: repository instructions loaded, bootcamp skills (`build-mcp-server`, `build-mcp-app`, `build-mcpb`) not registered in its skill registry, Git operations not hard-blocked — manual GitHub Desktop control instead. Do not count this check as passed |

## Still outstanding before Step 01

- Check 1: DONE — `step-00: readiness check` committed, tagged `step-00-done` and pushed.
- Check 7: take the official test in a Claude project, or record it here if it is completed later.

## Reflection

**Learned:** I now review the diff in GitHub Desktop before every push instead of pushing blindly from the command line — I see exactly what changed before the commit leaves my machine.

**Hard:** Claude Desktop's free tier would not give a session access to my local folder, so I chose OpenCode as the alternative and kept working; the official Claude project test (check 7) is still outstanding, which I have recorded honestly above.

**Next on my own:** Learn Zod in depth — book chapter 14, lessons 14.4 (Data models and schemas) and 14.5 (What a schema holds, and what it lets through), at agentfactory.panaversity.org.
