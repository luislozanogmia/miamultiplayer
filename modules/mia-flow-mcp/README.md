# Mia Flow connector (MCP)

Lets an assistant such as Claude or ChatGPT work through Mia. The assistant
gives direction; Mia does the work herself in her Flow chat, with her own
bots, tools, browser and approvals. It makes the same calls Flow's page makes
(`frontend/ai-mode.js`), so nothing new holds data and roles apply unchanged.

## Tools

| Tool | What it does |
| --- | --- |
| `flow_tell` | Says something to Mia and waits for her answer. |
| `flow_check` | What Mia said and did since the last call. |
| `flow_stop` | Stops what Mia is working on in Flow. |

Each answer has what Mia said, her last steps, anything waiting for the
person's OK, and whether she is still working. There is no tool to answer an
approval: the person gives it in Mia.

## Running it

```bash
MIA_FLOW_URL=http://127.0.0.1:4870 MIA_FLOW_KEY_FILE=/path/to/key node modules/mia-flow-mcp/server.mjs
```

| Setting | Meaning |
| --- | --- |
| `MIA_FLOW_URL` | Where this person's Mia answers. |
| `MIA_FLOW_KEY_FILE` | A file, readable only by its owner, holding the person's Mia key (`mia_…`). It is read for each call and never logged or returned. |
| `MIA_FLOW_WORKSPACE` | `solo` (default) or a workspace Mia knows. |
| `MIA_FLOW_TEAM` | Optional `hub_<team id>`: work in that team's Flow chat. |

It speaks MCP over standard input and output. It needs Node 20 or newer and
has no dependencies.

## Not built yet

- Sign-in for claude.ai and ChatGPT connectors (they need OAuth and a public
  address). Today the connector runs next to Mia with a personal key.
- A secure local model transport for an assistant to act as Mia's model.
  The ordinary Flow connector above remains available without it.
