# agent tornado

Give it a job. It splits the job into steps, gives each step to a small agent with
real tools, and runs them on your Mac. Point it at a project with failing tests and it
repairs a **copy**, reruns the tests, and shows you the change.

**Use [V5](V5/).** It is the first version proven end to end on free cloud AIs: it
switches between Groq, Gemini, NVIDIA and Cloudflare, and a real repair run took a
broken project from failing to passing.

## What's here

| Folder | What it is |
|---|---|
| [`V5/`](V5/) | **The current version.** Setup, tools and test results are in its README |
| [`V5/agent-tornado/tools/`](V5/agent-tornado/tools/) | The 17 tools the agents can use, and how to add your own |
| [`V5/omniroute/`](V5/omniroute/) | Setup for the gateway that switches between the free AIs |
| [`tools/`](tools/) | `improve.js`: logs failures and checks a proposed fix on a clean copy |
| `V4/`, `V4.3/`, `V4.4/` | Earlier versions, kept for history |
| `Projects/agent-vortex/` | The visualiser the tornado grew out of |

## Start

Follow [V5/README.md](V5/README.md#set-it-up). You need a Mac, Docker, Node 20 or
newer, Python 3.9 or newer, and a free account with at least one AI provider.
