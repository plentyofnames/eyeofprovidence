# Eye of Providence

A browser-based **Web MIDI editor for the controller pages and the sequencer of Rotary Club**, a custom firmware for the Behringer BCR32: four pages of 32 knobs and 16 keys, their names, each page's MIDI outputs, and the FH-2 sync entries [Night Shift](https://plentyofnam.es/nightshift/) makes; the sequencer's project, tracks, lines and arrangements (firmware 0.39 on). Derived from [Lilypad](https://plentyofnam.es/lilypad/), the EC4 editor for controlfrog.

▶︎ **Live editor:** https://plentyofnam.es/eyeofprovidence/

> **Unofficial.** Eye of Providence and Rotary Club are not made, endorsed or supported by Behringer. Behringer and BCR32 are trademarks of their owner; the FH-2 is Expert Sleepers'.
>
> **Editing a real unit needs the Rotary Club firmware (0.23 or later), which is not released yet.** The stock BCR32 firmware does not speak this protocol. Until then you can try everything against the built-in demo BCR32, and edit `.bin` images offline.

Plain HTML, CSS and JS modules: no build step, no dependencies.

## Try it

Open the [live editor](https://plentyofnam.es/eyeofprovidence/) and press **Demo BCR32** (or open it with `?demo`). The demo is a simulated BCR32 in the page, with three Night Shift pages, a TD-3 half page, a Rytm page and an empty page 4. Its panel at the bottom has the knobs (wheel or drag turns, click pushes), keys, T1–T4 and ZAQ/CTRL, and some faults to try. It remembers its stored image in your browser; **Reset demo** brings the demo back.

To run it locally, serve the folder over HTTP (modules don't load from `file://`):

```sh
python3 -m http.server 8000
```

and open <http://localhost:8000/>. After pulling a newer version, hard-reload (Cmd+Shift+R), since `http.server` sends no cache headers.

## Requirements

- **Chrome, Edge** or another browser with Web MIDI and SysEx. Safari has no Web MIDI. The browser asks for MIDI/SysEx permission once.
- For a real unit: a BCR32 running Rotary Club 0.23 or later, on USB (the sequencer view: 0.39 or later). **BCR32 (MIDI)**: pick the port (one named like `BCR32` / `BCR-32` comes first), **Connect**. Older firmware is refused. Once you've connected to one and MIDI is allowed, the page connects to it by itself when it opens (with a BCR32 port there).
- **The handbook** ([handbook.html](https://plentyofnam.es/eyeofprovidence/handbook.html), [handbook.pdf](https://plentyofnam.es/eyeofprovidence/handbook.pdf) to print), linked in the header: every machine's lanes, edit mode, the project menu, the keys. Copied from `bcr32-fw/docs` by `make handbook` there.

## Use

- **Connect** identifies the BCR32, reads the whole controller space (16 READs of 256 bytes), turns touch events on.
- **Pages 1–4** are the tabs (keys `1`–`4` too). Each page has its **name** (4 characters) and its **outputs** (USB, A, B: where the page's MIDI goes; all three = blank `FF`).
- **Knobs** are 4 rows × 8 as on the panel, **keys** 1–16 below. A box shows the name, what the knob sends, its push, `FH2` for a synced knob (red when the entry can't be used, e.g. the knob is no longer a CC or a 14-bit CC), a red dot when it differs from the BCR32. Blank cells show `off`.
- **Click** a box to edit it on the right: Turn (type, channel, number / note / NRPN, lower, upper, display, mode, link), Push (type, channel or page, number / note, key or toggle, display, lower, upper, link), the FH-2 entry (table A, B, C) with **Remove entry**, and the 15 bytes. A key has only its push and name. **Copy / Paste / Clear** a cell (⌘C / ⌘V too). Arrow keys move.
- **Several cells:** Shift-click selects a range (knobs or keys), ⌘/Ctrl-click adds or removes one, ⌘A all the page's knobs (or keys), Esc one again. The right side then sets a field on every selected cell it applies to (Turn: type, channel, lower, upper, display, mode; Push or key: type, channel, mode, lower, upper, display), and **Fill channels** / **Fill numbers** count up from the first cell's value (channels wrap after 16, CCs after 127, a 14-bit MSB after 31). **Copy** takes them all; **Paste** puts one copied cell into every selected one, several from the first selected on. One undo step each.
- **Send** writes only the changed ranges (WRITE ≤ 256 bytes each, each reply checked), then RELOAD: the BCR32 uses and stores them. Until RELOAD answers nothing counts as stored: a Cancel or an error leaves the written bytes "to send" (a Read meanwhile keeps the stored bytes as their baseline, so they stay to send), and the next Send writes what is left and RELOADs. When the BCR32 could not store the image (`7F 24 04`: no store, a flash error) it plays it until power-off and the editor says so; it stays to send. After RELOAD one GET_STATE more makes sure the answer was RELOAD's own (a T key on the unit sends a STATE too). An edit made while a Send runs stays yours and is kept by a Read. **Read** reads the BCR32 again; your edits stay (only the bytes you changed here, or a whole opened file). **Discard** goes back to what the BCR32 holds, for the view shown (the pages, or the sequencer; undoable). **As connected** goes back to what the BCR32 had when you connected, for the view shown, as an edit: Send puts it back on the unit, ⌘Z undoes it. **⌘Z / ⇧⌘Z** undo and redo everything, and show the view the step is in.
- **Follow**: turning or pushing a knob or pressing a key on the BCR32 selects it here; T1–T4 on the BCR32 switch the tab (in controller mode).
- **Play edits**: while you edit, the page the BCR32 shows plays your cells right away (EDIT, RAM only), before Send. Dropped when the BCR32 loads another page; sent again then. Switching Play edits off, or disconnecting, puts the stored cells back (by EDIT), so nothing unsent keeps playing. A T tap or Show on BCR32 for the page already in view changes nothing (firmware 0.24).
- **Save** writes the 4 KB image as a `.bin` backup; **Open** (or drop a file) loads one. Its bytes become changes to send.
- **Log** in the status bar shows the protocol messages.
- Unplugging the BCR32 disconnects at once; unsent edits stay.

## The sequencer (Rotary Club 0.39 on)

**Controller | Sequencer** at the top switches views. The sequencer's settings are spaces 4–6 of the protocol (docs/controller-protocol.md, "The sequencer"): the editor reads the project and the arrangements at Connect (19 READs), a track's 64 line heads when the track is shown (64 READs of 0x40), and a line's steps when it is shown (two lanes a READ). With older firmware the switch is greyed out; what the unit's firmware lacks isn't shown or sent (0.40: clock out, the transpose, a track's follows; 0.41: the CC machine and its CC 3–8). Another layout of space 4 is read-only.

- **Project:** tempo, timing and amount (0.51; before, the shuffle), sync, clock in, PC in / out / channel, the default scale and root, reset, change; the arrangement recalled last and the tempo playing (read-only). **Jacks:** CV 1–4 and Gate 1–4, each a track and what of it, and its level (0–10 V, 10 V).
- **Tracks:** the 16 tracks in a strip (machine, the line playing or muted). A track's settings: machine, channel, output, CTRL α / β (type and CC, with the machine's name for it), muted, a Plaits Chords track's chord CC, chord trim, TIMBRE CC (or none) and trim, a Knights Sampler's TIME window; the line playing (read-only) and its chain. **Lines:** T1-1 … T4-16 as on the unit (holds something, playing, unsaved, in the chain). A line's settings: length, start, offset, step, direction, shuffle, root and scale (each its own or the project's); an empty line's are greyed (the unit refuses them). **Steps:** read-only, one row per lane the line holds, 64 steps as two pages of 32, decoded as the unit shows them (notes as C3 = 60, a Knights Sampler's pitch in semitones, chords, trig conditions, REC, CTRL with its glide); steps outside the loop and muted steps dimmed, glides and slides underlined.
- **Arrangements:** 4 banks of 16. One's tempo (own or the project's), and for each track: sets it (or leaves it as is), its line, muted, its chain. **Use** makes an empty one (every track, the project's tempo, as the unit does; Send writes all of it); **Clear** deletes it on Send, its saved version on the unit too, and ⌘Z here brings it back (Send then writes it whole).
- **Editing steps** (Rotary Club 0.46 on): click a step in the grid to pick it, shift-click to pick a range along its lane; the bar above the grid sets them (a list, a number, a toggle for the lane), **− / +** move them a notch as the knob would, **Default** puts the lane's resting value back. Keys in the grid: arrows move, shift-arrows extend, **+ / −**, **Delete**. The grid shows the machine's lanes in the order of the unit's keys (an M303's ACCENT, GATE and SLIDE; a note machine's VELO, LENGTH, GLIDE and CHORD; a Knights Sampler's REC; a CC machine's CC 1–8). A changed step gets a mark until Send. An empty line has **Make line**: an empty line of the track's machine to edit; Send makes it on the unit first, then writes what was edited in it. The unit reads every line's lanes in a fixed order from 0.46 (a note line's 15, a CC line's 12), so a line's steps stay where they are however the unit stores it.
- **Copy, paste, move, delete** (Rotary Club 0.48 on; steps from 0.46): one undo step each, nothing on the unit until Send.
  - **Lines:** click a line to pick it, shift-click a run. Under the picker: **Copy** (⌘C), **Paste** (⌘V) from the picked line on, onto any track (a line pasted onto another machine's track becomes one of its machine as the unit carries it over, as Copy from does; lines past T4-16 are left out), **Move here** (pasted, then emptied where they were; the copy goes with them, so another Move here moves them on), **Delete** (⌫): emptied here, deleted on the unit by Send, their saved versions too. What's copied is read whole first (its steps too) and kept as it was then; Move here refuses lines changed since they were copied (or another project's). A line put over a shorter one is sent whole: the unit repeats a line's steps when it gets longer (as SEQ LEN), and Send writes the new line's steps over them. A line made longer by its length alone repeats its steps as on the unit.
  - **Track:** **Copy** takes its settings and its 64 lines; **Paste** puts them onto another track; **Delete lines** empties all of them.
  - **Arrangement:** **Copy**, **Paste** (⌘C / ⌘V too); an unused one pasted clears the one it lands on.
  - **Steps:** a step's number in the grid picks every lane (shift-click a range); a cell picks one lane's. **Copy** / **Paste** in the bar (⌘C / ⌘V in the grid): pasted from the picked step on, each lane into the lane of its id (a line without that lane leaves it out), past step 64 left out. **Default** with every lane picked (or Delete) clears the steps.
  - Pasting over lines that hold something, a track, a used arrangement, a move or a delete asks first, in a row with the button (Esc drops it). A move or delete names what uses the lines: the arrangements that set the track to them or chain over them, the track's chain, the line playing. These keep their line numbers, as the unit's do (Elektron's way): an arrangement playing a moved line plays the empty slot.
- **Chord voicings** (Rotary Club 0.47 on): a note machine's CHORD has a third list beside the chord and its octave: close, auto, inv 1–3, open (drop 2), wide (the root and 5th an octave down), as CHORD pressed again on the unit. Auto voice-leads from the chord the track played last. The grid shows them after the chord, "m7 +8va inv 2"; the Claude adapter takes "maj7 inv 1", "m7 -8va auto". On 0.46 the list isn't shown and a voicing is refused.
- **Claude** (on a local copy, `localhost` or a file, and on [studio.html](https://plentyofnam.es/eyeofprovidence/studio.html), this page behind a password, built by `bcr32-fw/tools/build_studio.py`; never on index.html): links the page to a Claude Code session's `eop` MCP server (`bcr32-fw/tools/eop_mcp.py`, port 8767): the session reads and describes lines, edits steps and settings (each call one undo step), makes lines, shows one. It never sends: Send stays yours. The `eop-patterns` skill in `bcr32-fw/.claude/skills/` says how.
- **Collect, then Send**, as for the cells: a changed field gets a red dot; **Send** writes only the changed fields (a two-byte field always whole), then reads them back: what the unit didn't take shows its value again and is named. A line emptied on the unit refuses its WRITE: its edits are dropped, named, and the rest goes on. Sequencer WRITEs play at once and stay unsaved on the unit until STORE there; no RELOAD. **Read** keeps your edits (field by field; of the jacks' levels and an arrangement's tracks set and muted, bit by bit), **Discard** drops them, **⌘Z / ⇧⌘Z** undo and redo them with the cells'. A read cancelled or failed shows **Read** to try again.
- **`37` from the unit** (an edit there, a recall, a seam's line change, a WRITE): the project is read again, and the arrangements unless it was only a seam; the line shown and the line its track plays too. With nothing changed in either, the lines changed: the track shown has its heads read again, the other tracks' lines are read when shown ("changed on the unit"). The `37` of the editor's own Send changes nothing.
- **A machine of another engine** (an M303 or TD-3, a note machine, the CC machine), or one to or from off, sent from here or set on the unit: the unit carries each of the track's lines over as it loads it, and keeps it so until it's edited. So the track's lines are read again when shown, as the unit has them now. An M303 to a TD-3 and back changes nothing.
- The demo BCR32 is 0.49 with a small project (and an empty one, Sketch) (an M303 acid line, a Generic chord line, a Knights Sampler, Plaits Chords, a CC machine, three arrangements, jacks on tracks 1 and 3). **Next arr** and **T1 next line** in its panel play the unit's side (a `37`).

## Projects (Rotary Club 0.48 on; the unit's own, 0.49)

**On the BCR32** (0.49): the unit's projects, up to 16 by name, the one playing marked (and "unsaved edits"), each one's size, a bar of the free room. Each acts on the unit at once, no Send:

- **Load** (only while stopped, and with nothing unsent here): unsaved edits on the unit ask **Save** or **Lose**. Then the editor reads the sequencer again; undo starts there.
- **Rename** (1–16 characters), **Delete** (asked; never the one playing).
- **To folder**: read whole into a `.rcproj` with the unit's pages (a free file name).
- **Copy to…**: **New** (named after it, "Song 2") or over another (asked; never the one playing).
- **Copy from**: the Copy view, with it as the source. The Copy view's **To** takes this project or another on the unit: a copy into another is written there at once, as saved.
- In the folder, **To unit** saves a file's sequencer on the unit as a new project, not loaded (named after the file).
- Another project is read and written through its view spaces (`js/unit.js`, `ViewDevice`): the one playing plays on.

**In the folder:** a project is the BCR32's 4 pages and its sequencer (the project, the tracks, every line that holds something, the arrangements), one `Name.rcproj` file (JSON, each image in base64; `js/projfile.js` says how).

- **A folder you pick once** (Chrome, Edge: the File System Access API), say Documents › BCR32 Projects. The browser keeps it; after a restart it asks again: **Allow**. **Change** picks another. Its projects are listed newest first, each by its file's name (renamed in the Finder, it shows so; the folder is read again when you come back to the editor): what each holds and when it was saved.
- **Save** (a name, then Save): with a BCR32 connected, everything its sequencer holds is read first (space 4's line bitmap, then each line whole), then the pages and the sequencer as the editor has them, your unsent edits too, go into the file. **Replace** when another project has that name. Offline: the pages, and the sequencer as read whole before (or as opened).
- **Open** makes a project's pages and sequencer the editor's; **Sequencer** or **Pages** only one of them. Its bytes become edits to send, one undo step: the project's settings and the arrangements as the file has them, its lines made where the unit has none, made again where the track's machine gives them another engine, every other line on the unit emptied. **Send** writes it all and then **saves it on the unit** (SAVE, as STORE held there), so the unit keeps it. Opened offline, the pages wait as edits and the sequencer opens when a BCR32 connects.
- **Copy from** takes a line or a whole track from a project in the folder into the editor's sequencer. Pick a track of it, then **Whole track** or one of its lines; then a track here and, for a line, its place.
  - A line becomes a line of the machine its new track plays, as the unit carries a line over to another engine: lanes of the same id keep their steps, the others start at their defaults. M303 to a note machine: an accent becomes velocity 127, a slide a note just longer than its step, LENGTH the nearest note length for the step (a velocity, length or chord set there kept). Back: past velocity 100 an accent, a note longer than its step a slide, a shorter one LENGTH by the step (an accent, slide or LENGTH set there kept).
  - A track brings its settings (machine, channel, output, senders, chain) and all 64 lines. Its lines here that the file's track hasn't got are emptied.
  - The arrangements stay as they are.
  - What it lands on is read first. The copy is one undo step, and **Send** puts it on the unit; nothing is saved there until STORE.
- **Rename** gives a file a new name, and the name in it too (another file's name is refused; a change of case only is fine).
- **Delete** moves a file into the folder's **Deleted**.
- A `.rcproj` opens from **Open** or a drop too; a browser without the folder API saves a project as a download.
- Needs 0.48 for the sequencer (the bitmap, emptying a line, SAVE); with older firmware a project holds only the pages.

**The FH-2 sync:** any controller command (Connect reads space 2) switches the BCR32's FH-2 sync off until its USB goes down (controlfrog: until power-off). Moving the cable from the Mac to the FH-2 brings it back.

## Import Night Shift's pages

Night Shift writes its FH-2 pages into an EC4's setup 15. **Import** copies them onto the BCR32's pages, two EC4 groups side by side on one page: EC4 group 1 → page 1 left, group 2 → page 1 right, group 3 → page 2 left …, with each knob's table A, B and C entries and the sync header (byte 4 = 0).

1. **Import** (top right).
2. Either **Read EC4**: the EC4 running controlfrog on its MIDI port (pick it in the list; Lilypad and Night Shift's EC4 link must not be connected meanwhile, only one host at a time). It reads setup 15's groups 1–8 and the tables (~1.5 s), nothing is written to the EC4. Or **Open .syx**: a Lilypad full EEPROM dump (with the tables) or an "all setups" file (cells only). **Demo EC4** reads a simulated one.
3. The groups found are listed; the ones with pages are ticked. **Import N groups** replaces those half pages (and the FH-2 header) in the editor; the other knobs stay. Imported knobs are outlined until **Hide marks**. ⌘Z undoes it.
4. **Send**.

## Tests

```
deno run --allow-read test/run.js      # or: node test/run.js
```

or `test/` in the browser (on the live site: https://plentyofnam.es/eyeofprovidence/test/). 87 tests: framing (pack, unpack, checksum, frames), the cell record round trip and clamps, a key's dropped push types, outputs, sync entries, the EC4 → BCR32 mapping (cells and tables), the import from a fake EC4 over Lilypad's device code (controlfrog 0.13 and 0.12) and from `.syx` files, Night Shift's free knobs as blank cells, reads and chunked writes against the mock, a RELOAD the BCR32 could not store, the Read after a Send that failed after a WRITE, WRITE errors, busy retries, touch and state events, EDIT, the live link (EDIT for the page in view, again after a page change, back on drop, nothing with Play edits off), bulk editing (a field on several cells, fill, copy and paste of several), History's merging, an edit made during a Send, a band entry the firmware ignores; the sequencer: the space 4, 5 and 6 layouts (round trips, little-endian, signed trims), the lanes' names, the fields byte by byte, Send's chunks for each space (only changed fields, never split, a chain's first and last together), reads against the mock (project, arrangements, a track's heads, a line), WRITE as the firmware takes it (lanes and empty lines refused, read-only, out-of-range and half fields ignored, `37` only on a change, a machine's own controls, a longer line), Send and read back, Read keeping edits (bit by bit for the masks), undo, the 0.39 gate, what 0.39 and 0.40 lack (neither sent nor taken), a line refused on Send, a Send that stops partway, Clear and its undo, Use, as connected, a `37`'s reads, the fields' names, a Plaits chord past 95; 0.46: the steps as two-byte fields, the ops by name and their round trips, a line made here and sent (made first, then only its edits), nothing of them sent to 0.45; 0.48: the line bitmap, a line emptied, SAVE against the mock, a project file written and read back, a project sent onto a unit holding another (lines made, made again with another engine, emptied, then saved), a line emptied, sent and undone; copying from a project file: a line as a line of another engine (lanes by id; accents, slides and LENGTH carried over as the unit does, and back), a line and a whole track onto a unit holding another project, sent and read back; within a project: lines known before an edit (an empty line's steps without a READ), put, moved (onto themselves one on too), emptied (one made here and emptied, undone with its steps), a track onto another, arrangements pasted (made used whole, cleared by byte 0), each undone and sent; the view's copy and paste (seqclip): asked before replacing, moving, deleting, what uses a line named, the clipboard following a move, a line changed since copied refused, steps by lane; 0.49: `50`/`51` and the view spaces, space 7's names, the demo unit's projects (a file sent through a view and read back, copies, LOAD asked, lost and saved, delete, rename, FULL); a line moved onto a shorter one (sent whole over the steps the unit repeats; root and scale too) and one made longer here (its steps repeat as SEQ LEN, an edited one kept); a machine of another engine (the track's lines read again, carried over; the unit's kept until edited; a TD-3 none); the projects folder (each by its file's name, Rename: the file and the name in it, another file's name refused, a change of case on a caseless folder); index.html's stamps current.

## Deploying

Pushing `main` deploys. GitHub Pages lets a browser keep each file for 10 minutes, so `index.html` asks for every file by a hash of its contents (`style.css?v=…`, `js/app.js?v=…`, and an import map for the modules): a deploy never mixes a cached old file with new ones. After a change to `js/` or `style.css`:

```
deno run --allow-read --allow-write tools/stamp.js      # or: node tools/stamp.js
```

then rebuild `studio.html` (`bcr32-fw/tools/build_studio.py`). The tests fail while a stamp is out of date.

`../tools/check_editor_sim.js` drives `js/proto.js` against the firmware's own protocol code (sim_ctl).

## Files

`js/app.js` the UI · `js/projfile.js` the project file · `js/projects.js` the projects folder · `js/seqview.js` the sequencer view (its grid edits steps from 0.46) · `js/seqclip.js` copy, paste, move and delete in the sequencer view · `js/seqops.js` a line's steps by name: lanes, words, ops, a readable line (the grid and the Claude adapter) · `js/eopbridge.js` `window.EoP` and the Claude bridge (local copies only) · `js/seq.js` the sequencer's spaces 4–6 (layouts, fields, names, lanes, Send's chunks) · `js/seqstore.js` the sequencer as the editor holds it · `js/seqmock.js` the demo BCR32's sequencer · `js/model.js` the 4 KB image, the cell record, rules, sync tables · `js/proto.js` framing and messages · `js/device.js` the host client · `js/mock.js` the demo BCR32 · `js/store.js` the image and the BCR32's copy, diff chunks · `js/import.js` Night Shift's EC4 pages → BCR32 · `js/demo.js` the demo images · `js/midi.js` WebMIDI · `js/live.js` the live link (Play edits) · `js/bulk.js` several cells at once (after Lilypad's) · `js/history.js` Lilypad's · `js/dom.js` Lilypad's at e1f3d8b, without its popup, plus a fix for number boxes to take back there (a redraw keeps their typed text and doesn't commit it) · `js/ec4/` Lilypad's EC4 code byte for byte as Lilypad e1f3d8b (protocol, device, model, `.syx`, mock): copy them over again to re-sync · `tools/stamp.js` index.html's stamps (Deploying).

## Choices made here

- **Mode** values above 9 count as Acc2, as Rotary Club does (controlfrog's firmware loads them as Acc3, Lilypad's model as Acc0). **Display** (scale) values above 8 show as 0–127, as controlfrog's loader.
- **Names in words**, not the EC4's 4 letters: CC, CC 14-bit, CC rel, Prog change, Pitch bend, Aftertouch, Note, NRPN; modes ÷8, no accel, accel low … steps of 6; pushes … to lower, to upper (the same on the BCR32's screen and in Night Shift's BCR32 tab).
- **A 14-bit CC (the EC4's CCAh) is always 14-bit**, as on controlfrog; pitch bend and NRPN only with the scales off / 1000 / ±500 / 9999. Lower and upper are 12-bit (0–4094, or 16383).
- **Link** isn't offered on knob 32 or key 16 (there is no next one); a key's push links to the next key.
- **Keys** show Set and the encoder push types (Acc0, Acc3, LSp6, Min, Max) greyed out: a key has no encoder, and the firmware plays such a key as off (the spec says so); a key stored with one shows "off" and a note. A Grp push picks page 1–4. Set is listed but does nothing.
- **Names** take any printable ASCII (`20`–`7E`), as Rotary Club shows them (the EC4 took fewer).
- **Switching a blank cell on:** knob → channel 1, CC 20 + knob number − 1 (a 14-bit CC: 1–31, the whole 0–16383), accel low, display 0–127, push off; a knob's push switched on → CC 64 + knob number − 1 (clear of the knob's own CC and of the 14-bit LSBs 33–63), channel 1, key mode; key → Note 36 + key − 1, channel 1, key mode, note off at velocity 64, LED display on. Switching between 7 and 14 bits keeps the ends (127 ↔ 16383).
- The header (`BCRC` 01) is written with the first edit of a blank image.
- **Import:** a page's name comes from its left group (or the right one when only that is imported); imported pages get outputs `FF` (all, so the FH-2 on USB hears them). Night Shift's free knobs (CC 119 relative on the pages channel, Acc0, display off, no name, no push, no entry: the EC4 has no "off") become blank cells. Groups with no name, no named knob, no push and no entry count as empty and aren't ticked. From an "all setups" `.syx` (no tables) the imported knobs' entries are cleared and the header is kept. Table C is copied only from controlfrog 0.13 on (from a device). The header is copied as it is (byte 4 = 0); a format-1 table is warned about, not converted.
- **Play edits** sends EDIT for keys as cells 32–47 (as TEXT counts them), only for the page the BCR32 reports. The firmware answers `7F 2C 06` to an EDIT for another page (0.27 on; `01` before; controlfrog ignores it): the editor asks GET_STATE, and the page's STATE sends the edits again. Edits are measured against what the controller last loaded (RELOAD, power-on), not against what a Send wrote into its RAM since.
- **Follow** switches tabs only in controller mode (mode 1), and never while a name box, number box or list anywhere in the page has the focus.
- WRITE ranges join across up to 8 unchanged bytes; reserved bytes are never written. RELOAD gets 5 s (it writes the store). A busy reply (`7F cmd 03`, rcproto.h) is tried again after 20 ms.
- Connecting keeps edits made before (a file, an import, offline edits) as changes to send; Discard takes the BCR32's.
- **Sequencer Send:** only changed fields, one WRITE per run of adjacent ones; unchanged bytes are never rewritten (the unit changes mutes and lines while it plays), except between an arrangement track's chain first and last when both changed: the firmware checks them as a pair, so they go in one WRITE with the bytes between. Read back after: the project whole (a machine change sets its senders), each arrangement and line head written. A chain is first < last, as the firmware takes it. An arrangement whose used byte changes goes whole: cleared, byte 0 alone (the unit deletes it whatever else it holds); made used, its 56 bytes in one WRITE (any WRITE makes it used, every track set). One unused both here and there sends nothing.

## Not done

- Not tried on hardware: a BCR32 with 0.27, and the EC4 import over real MIDI (both only against mocks). Port names are matched by `/bcr-?32/i` and `/faderfox ec4|ec4/i`.
- TEXT (value texts) isn't sent; that's Night Shift's live link.
- Creating FH-2 entries (Night Shift makes them); copying whole pages; Lilypad's replug reconnect and one-tab-per-unit coordination.
- Copy, paste, move and delete within a project only against the demo unit so far; step editing not tried on hardware yet (the mock and sim_ctl, firmware 0.46). An arrangement doesn't follow a line moved (by design, as the unit's).
