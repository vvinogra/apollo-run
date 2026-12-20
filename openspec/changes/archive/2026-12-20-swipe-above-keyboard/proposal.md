## Why
In AndroidWorld, 20 of the 27 tasks apollo still fails run out of actions. In the two Recipe-from-Markor tasks the planner hid the keyboard before every next field (22 actions), then tapped the field and brought the keyboard back. Scrolling the form with the keyboard up saves that action, but a swipe that starts or ends on a keyboard types (glide typing) or moves the cursor instead of scrolling: the swipe geometry starts an upward swipe at 80% of its region, which with a keyboard up lies on the keyboard.

## What Changes
- When the hierarchy shows a keyboard docked in the lower part of the screen (a node in an input method's window on Android, the keyboard role on iOS), a swipe's region is cut to the part above the keyboard's top edge: the whole screen when the swipe names no target, the target's bounds (or the region around a point) otherwise. With no keyboard, swipes are unchanged. The MCP host's `act` uses the same geometry.
- `IME_PACKAGE` moves from the MCP host to the agent package, so both use one list.
- The planner prompt gains an `<efficiency>` section: one value in one `input_text`; keep the keyboard up in forms and swipe the form instead of hiding it; drag a slider to the screen edge for its maximum or minimum; a named file keeps exactly its name; long-press an item for options its menus lack; convert instead of changing settings; read lists before opening items and note what each opened item shows.

## Impact
- `packages/agent` (`keyboard.ts`, swipe geometry in `intentToAction`, planner prompt), `packages/mcp` (imports `IME_PACKAGE`), tests.
- Spec: `agent-loop`, new requirement "Swipes stay above the keyboard".
