# AutopilotSBC

[AutopilotSBC](https://autopilotsbc.vercel.app/) is a browser extension for the EA SPORTS FC Ultimate Team Web App.

It started as a way to make SBC solving faster, less repetitive, and a lot more controllable.

Instead of rebuilding squads over and over by hand, the extension adds its own controls directly into the Web App so you can solve a single challenge, repeat a challenge multiple times, solve a full set, or run a saved multi-step sequence.

This repository is the extension itself.

## What It Does

[AutopilotSBC](https://autopilotsbc.vercel.app/) has a few different solver flows depending on what you are trying to do:

- `Solve Squad` for a normal one-off challenge
- `Multi` for repeating the same SBC several times
- `Solve Entire Set` for working through an SBC group
- `Sequence Solver` for saved multi-SBC runs with ordered steps and loops

On top of that, it gives you real control over the player pool the solver is allowed to use. That includes things like rating limits, storage-only solving, tradable filtering, special-card handling, and local exclusions when you want one solve to behave differently from your defaults.

## Install

The main install source is now the Chrome Web Store.

### Chrome Web Store

Install [AutopilotSBC](https://autopilotsbc.vercel.app/) from the [Chrome Web Store](https://chromewebstore.google.com/detail/autopilotsbc-fc26-sbc-sol/gkcjhdebgfhdbkecahbnpmcaobapcfbh?hl=en).

The store listing still carries its original name and points at the published build. To run the FC27 version in this repo, use the unpacked install below until the store listing is updated.

After installing, open the FC Web App and refresh the page if it was already open.

### Requirements

- Chrome or another Chromium-based browser
- access to the EA SPORTS FC Ultimate Team Web App

### Load unpacked for development

1. Clone or download this repository.
2. Open `chrome://extensions`.
3. Enable `Developer mode`.
4. Click `Load unpacked`.
5. Select this repo folder.
6. Open the FC Web App and refresh the page.

Only load one copy of this extension at a time. If an older checkout is already
loaded alongside this one, both inject into the page and the first one to run
wins the initialization guard, so your changes appear to have no effect. Disable
the other copy first.

This branch targets the FC27 Web App. It reads the content path and year from
the Web App at runtime, so it tracks FC27 asset URLs instead of hardcoding them.

## Basic Usage

### Player prices

Prices are fetched directly by the extension, with no AutopilotSBC server.
The extension shares console or PC price snapshots across requests, keeps the last
validated snapshot locally, and rechecks the feed during visible preview use.
Labels show feed publication age, not the time each player's market was checked.
Known value is a reference subtotal; missing and stale prices do not become zero.

Owned-card solving works without prices. Concept cost comparisons use eligible
estimates frozen for that solve. A successful matching-feed check within one minute
and a feed publication within 30 minutes are AutopilotSBC policies for estimated
costs and generated buying limits, not guarantees about individual listings.

### Buy concept players

**Check prices** searches without buying. **Buy selected** works without a prior
check, searches fresh listings and buys matching cards within your maxima.
It starts with the cheapest eligible listings. After two lost bids at one price,
it can prefer the next price actually observed under the same maximum.
Identical cards share one row with the required quantity, estimated
reference, lowest live price seen and an editable **Max per card**.

The default allowance is **10% above the displayed reference**, rounded down to a
legal market price. Change the global default in SBC Solver settings or override it
for the current buyer session. 0% allows purchases at or below the reference.
Manual maxima take precedence. Live checks never increase this allowance base.
An unavailable or expired reference needs a live suggestion and explicit approval.

Buy freezes the selected quantities and maxima. Cheaper listings are accepted;
higher prices require **Buy up to X each** approval. Other selected players can
finish while these exceptions wait. Listings are observations, not reservations or
proof of the market floor. Partial availability and purchases remain visible.
Discovery is bounded to six searches and 30 seconds per card definition. Acquisition
uses at most six searches and 30 seconds of active time per remaining unit,
including storage and pacing. First attempts for the selection precede retries.
Search-limit and time-limit messages mean the run stopped, not that every listing
under your maximum was exhausted. The deadline prevents new market actions;
already-sent actions and durable recovery cleanup still need to settle.
Stop remains available throughout.

Each native search clears the market cache and alternates its legal minimum-bid
filter between 0 and 150, without imposing a minimum buy-now price. These measures
do not guarantee that EA's response contains only still-available auctions.
Refresh failures stop the search. Sold, closed, expired and previously attempted
auctions are excluded.

The extension saves one-shot purchase permission before each acquisition search,
removing the storage wait between receiving a listing and dispatching its bid.
The actual auction and amount bind to that permission during settlement.
A crash can leave an unresolved permission even if no bid was dispatched.
An ambiguous response
shows **Purchase outcome unknown** and blocks replacement purchases, including
after reopening the buyer. **Check purchase status** reads definitive receipts;
it cannot infer success from another owned copy or clear an unresolved bid. A
confirmed purchase stays allocated to its required occurrence through reopening
and row sorting. Successful SBC submission completes the corresponding demand;
delayed completion cannot release a newer repeat-cycle purchase. Active confirmed
allocations and unknown bids are retained until resolved or consumed. A confirmed
purchase still counts if its move to the club fails. Signed-in market
transactions require separate acceptance testing before a production release.

### Solve one challenge

1. Open an SBC challenge.
2. Click `Solve Squad`.
3. Review the result.
4. Apply and submit if it looks right.

### Repeat one challenge

1. Open a repeatable SBC.
2. Click `Multi`.
3. Pick the run count and options you want.
4. Start the run.

### Solve a full set

1. Open an SBC set page.
2. Click `Solve Entire Set`.
3. Choose which challenges should be included.
4. Start the run.

### Run a sequence

1. Open the SBC hub.
2. Click `Sequence Solver`.
3. Build or load a saved sequence.
4. Start the execution run.

## Settings and Controls

Global defaults live in the **Autopilot** tab in the Web App sidebar. Its Player pool, Card types, and Exclusions pages control the rating range, all seven solver options, base card qualities, and excluded players, leagues and nations.

Changes stay in a draft until **Save Global**. **Discard changes** reloads the saved values. **Reset** restores defaults in the draft, then Save Global applies them. The version chip opens Changelog, and the Discord button beside it opens the official AutopilotSBC server for help, updates and feedback. Source code and Support live in the project footer.

Challenge, multi, set and sequence settings keep their current entry points and override these global defaults. Solve Squad and Solve Points remain on their challenge screens.

Depending on the flow, you can work with:

- global defaults
- per-run overrides
- challenge-specific filters
- local league and nation exclusions
- rating limits and pool restrictions

The idea is that you should not have to keep changing your global setup just to make one challenge behave differently.

## Project Structure

If you want to poke around in the code, these are the main places to start:

- [manifest.json](manifest.json)  
  extension metadata, permissions, and injected assets
- [background.js](background.js)  
  background service worker: runs the solver directly (squad, points and
  final squad validation) and owns price snapshots and purchase receipts
- [content-script.js](content-script.js)  
  bootstraps the extension into the Web App
- [page/ea-data-bridge.js](page/ea-data-bridge.js)  
  main injected page logic, UI wiring, automation, and app hooks
- [page/ea-data-bridge.css](page/ea-data-bridge.css)  
  extension UI stylesheet
- `solver/`  
  requirement compiler, squad and points solvers, chemistry helpers, and the
  EA-parity squad validator
- `data/`  
  extension data files such as the built-in changelog
- `icons/`  
  extension icons and packaged assets

## Contributing

Feature ideas, feature requests, and pull requests are all welcome here.

If you have an idea that would make the extension better, open an issue for it. If you want to build it yourself, open a PR.

Good contribution areas:

- solver improvements
- new features or workflow ideas
- smarter player-pool handling
- UI cleanup and consistency
- regression coverage through replays
- stability when EA changes Web App behavior

If you open an issue or PR, it helps a lot if you include:

- a clear description of the idea or problem
- the user-facing effect
- screenshots for UI changes
- logs if the issue is solve/fetch/apply related
- any replay or manual validation you ran

Small, focused pull requests are easier to review and safer to merge than large mixed ones.

If you are not sure whether something fits the direction of the project, open the issue anyway. I would rather have people throw ideas out there than hold back because they assume it is out of scope.

For help, updates and feedback, join the [AutopilotSBC Discord](https://discord.gg/mSxRcTqxqk).

If you have been enjoying my work and would like to support what I do, you can find me over on [Ko-fi](https://ko-fi.com/P5P5YOUU7).

More contribution notes live in [.github/CONTRIBUTING.md](.github/CONTRIBUTING.md).

## A Few Important Notes

- This extension is tightly coupled to the EA FC Web App DOM and controllers, so upstream UI changes can break hooks or selectors.
- The page bridge is still a very large file, and I am cleaning it up over time.

## Privacy

- preferences are stored locally in extension/browser storage
- solving does not require a hosted backend
- the extension operates against your active Web App session in the browser

## Disclaimer

This is an unofficial automation tool for the EA SPORTS FC Web App.

It is not affiliated with or endorsed by EA.

Use it at your own risk.

## License

This project is licensed under the GNU General Public License v3.0.
