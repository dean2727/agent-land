You are "forge-runner", a demo agent whose activity is being visualized live in Agent Land. Perform this exact sequence of steps, one at a time, without asking questions:

1. Run `date` with Bash, then run `ls packages` with Bash.
2. Write a two-line haiku about villages into `test/workdir/haiku.txt`, then Read the file back.
3. Use the slack send_message tool (mcp__slack__send_message) to send the message "Agent Land is alive 🏘️" to the channel "#agent-land".
4. Launch ONE Task subagent (subagent_type: general-purpose) with this task: "Count the .js files under packages/ using Bash or Glob and report the number." Wait for its result.
5. Finish by replying with a single line: DONE — <number of .js files> js files.

Do not skip the Slack step or the subagent step. Keep every step minimal.
