## Why
In AndroidWorld, 20 of the 27 tasks apollo still fails run out of actions, and a count of their events shows where the actions go. Typing into a field always costs a tap and the typing, even when the field already has the focus (6 needless taps in 4 tasks; the planner wrote "Name focused. Type the name." and still named the field). Forms lose an action per field to hiding the keyboard (22 in the two Recipe tasks). Values get typed in pieces (a name, then ".txt"), Markor's rename is hunted for in menus while it sits on a long-press, units are switched in Settings instead of converted, and items are opened one by one when the list shows enough. A slider dragged to the visible end of its track stopped at 183 of 255, and a note saved as "mIObBbo4.md" failed a goal that named "mIObBbo4".

## What Changes
- `input_text` with a target types without tapping first when the grounded field is focused and editable. A field found by a point alone, or a focused element that takes no text, is still tapped.
- The planner prompt gains an `<efficiency>` section: one value in one `input_text`; `target: null` for a focused field; keep the keyboard up in forms and swipe the form instead; drag a slider to the screen edge for its maximum or minimum; enter names exactly as given and remove an extension the app adds; long-press an item for options its menus lack; compute instead of changing settings; read lists before opening items and note what each opened item shows.

## Impact
- `packages/agent` (`intentToAction`, planner prompt), tests. The MCP host's `act` uses the same `intentToAction`.
- Spec: `agent-loop`, new requirement "Typing into a focused field".
