# Bugs found while using the panel

Each entry: what was broken, the cause, how to reproduce it, the fix, and what was tested. Fixes land on their own branch; this file records them.

## 1. The automatic-trigger editor reports a saved change it never applied

**What was broken.** On the Scripts tab, editing a bot's automatic trigger and unticking **Enabled** then pressing **Save trigger** looked like it worked: the checkbox read unchecked and the editor closed without an error. After a page reload the trigger was still enabled, and it fired on schedule. A control that says "saved" while the setting is unchanged is the worst kind of bug here, because the only way to notice is to reload and check, and the cost of missing it is a script running that the user believed was off.

Found on production, 2027-01-02 around 11:59-12:04, on bot 2's payout trigger (daily 12:00 Europe/Berlin). The intent was to stop that day's 12:00 run; the run fired because the disable had not applied.

**Cause (as observed, not yet fixed).** The checkbox state only changed in the DOM when the change was made by a script rather than a real click: the panel's checkbox is a controlled input, so a synthetic `.click()` flips the DOM state without reaching the handler that owns the value. The editor then saves the unchanged value and reports success. A real click on the same checkbox does apply and does survive a reload, so the save path itself works; the gap is that the control can show a state the model never received, and nothing in the UI distinguishes "saved" from "the value I just sent was the old one".

**Repro.**
1. Open a bot, Scripts tab, an automatic trigger, Edit.
2. Toggle the Enabled checkbox without a real user click (for example `document.querySelector('input[type=checkbox]').click()` from the console), then press Save trigger.
3. Reload: the trigger is still enabled. The editor gave no error.

**Fix.** Not made yet, deliberately: it needs the normal flow and a decision about how to make a controlled checkbox impossible to desync. Options: make the editor read the checkbox state from the same state object it saves and disable Save when nothing changed, or block saving until a change event has actually been observed, or replace the checkbox with a button whose handler owns the value.

**What was tested.** Nothing yet. Verified only that a real click on the checkbox and Save trigger does persist across a reload, which is how the trigger was finally paused.

**Why it is recorded rather than fixed in passing.** It was found during a read-only observation task; the instruction was to record it, not to change the panel.
