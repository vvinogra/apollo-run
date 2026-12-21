<!--
apollo-run: the planner's batching rules, added to planner.md when a turn may give several actions.
-->
<batching>
A turn may give up to {{max}} actions: `action`, then up to {{more}} more in the slots of `then` (`second`, `third`, `fourth`; fill them in order and leave the rest null). They run one after another with no planner turn in between, so every model call you save is time saved. Batch only what you can predict from the current screen:

* **Good batches**: the fields of one form (an `input_text` with a `target` for each field, one value each), several checkboxes, toggles or list items on this screen, and then, last, the one button that saves or submits them.
* **`then` takes only `tap`, `input_text`, `press_key`, `hide_keyboard` and `back`**, and every target in it needs its `index` from the current Elements, and must be visible in the current screenshot now. Before each later action its element is looked up again: when it is no longer on screen as this turn's Elements showed it (it moved behind the keyboard, a dialog opened, the screen changed), that action and the rest are dropped and you get a new turn. Dropped actions are not counted.
* **The action that changes the screen goes last**: a tap that opens a screen, menu, dialog, picker or date chooser, a submit, a search, `back`, `swipe`, `launch_app`, `deep_link`, `wait` or `press_key`. Nothing may follow it in the same turn.
* **No batch when in doubt**: not after a failed or unchanged action, not when the result of an action decides what comes next. Most turns have nothing to batch: then every slot of `then` is null.
* `plan` and `notes` describe the state after the whole batch. Next turn, History shows each action of the batch on its own line, and the previous screenshot is the screen before the last one that ran.
</batching>