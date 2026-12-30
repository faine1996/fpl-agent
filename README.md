# FPL agent

A free Telegram helper for your Fantasy Premier League team. It runs on your own Google account with Google Apps Script. There is no server and nothing to pay.

- Before every gameweek deadline it sends advice twice: at 19:00 Israel time the evening before, and again 6½ hours before the deadline. FPL gets slow in the last 5 hours, so both leave you time to act. Midweek gameweeks work the same way.
- Each message has transfers, starting XI, bench, captain and vice-captain, with reasons. Injury news always shows its source and date.
- You can write to it normally, for example "who should I captain?", "is Saka fit?" or "sell Isak for Watkins", or tap the buttons.
- **Injury news** covers your own squad. **All injuries** covers the whole league, most-owned players first, with a button for each club. "Arsenal injuries" works too.
- It starts in practice mode and cannot change your real team.

## Set it up

Do this on a computer. You need your Google account and the Telegram bot you already have.

**1. Collect four values**

| Name | Where to find it |
|---|---|
| `TELEGRAM_BOT_TOKEN` | In Telegram, open **@BotFather**, send `/mybots`, choose your bot, tap **API Token** |
| `TELEGRAM_CHAT_ID` | In Telegram, open **@userinfobot** and tap Start. It replies with your ID. Or leave it out: `setup` will show it |
| `FPL_TEAM_ID` | On the FPL website open **Points**. It is the number after `/entry/` in the address |
| `GEMINI_API_KEY` | Optional, for friendlier wording and free questions. Create one at [aistudio.google.com/apikey](https://aistudio.google.com/apikey). Do not turn on billing |

**2. Create the script**

1. Open [script.new](https://script.new).
2. Delete everything in the editor. Paste all of [`apps-script/Code.gs`](apps-script/Code.gs) (use the **Copy raw file** button on GitHub) and press **Ctrl+S**.
3. Click the gear icon (**Project Settings**). Under **Script Properties** add the values from step 1, using exactly those names, and save.

**3. Publish it**

1. Click **Deploy > New deployment**. Click the gear next to "Select type" and choose **Web app**.
2. Set **Execute as** to **Me** and **Who has access** to **Anyone**. Telegram needs this to reach the script. Messages from anyone but you are ignored.
3. Click **Deploy**, then **Authorize access**. Google warns that the app is not verified, because you made it yourself. Choose **Advanced > Go to … (unsafe) > Allow**.
4. The last window shows a **Web app** link that ends in `/exec`. Click **Copy** under it, then **Done**. If you closed it, the link is under **Deploy > Manage deployments**.

**4. Tell the script its own link**

1. Click the gear icon (**Project Settings**), scroll to **Script Properties** and click **Edit script properties > Add script property**.
2. Property: `WEB_APP_URL`. Value: the link you copied. Click **Save script properties**.

**5. Start it**

1. Click the **Editor** icon (`< >`) on the left.
2. Look at the function menu in the toolbar, next to **Debug**. It must say `setup`. If it shows another name, such as `tick`, click it and choose `setup`.
3. Click **Run** and wait for "Setup finished" in the log at the bottom.
4. Open Telegram and go to your private chat with your bot, the one you created in @BotFather. "Your FPL helper is ready" arrives there, and so does all later advice. Tap **Team advice** to try it.

If `setup` stops with an error, the red text in the log says what to fix. Fix it and run `setup` again.

**6. Turn off the old bot**

Do this as soon as step 5 works. A Telegram bot can have only one listener, so the old workflow would fail on every run from then on.

1. On a computer, sign in to GitHub and open the [FPL Agent workflow page](https://github.com/faine1996/fpl-agent/actions/workflows/fpl-agent.yml).
2. Click the **⋯** button at the top right of the list of runs, beside the "Filter workflow runs" box.
3. Click **Disable workflow**. The page then says that the workflow was disabled manually. Nothing is deleted, and the same place has **Enable workflow**.

## Saving to your real team (optional)

Advice needs no FPL login. Leave this off unless you want the bot to save for you. **It has not been tested against a real FPL account from Apps Script**, so watch the first save and check the FPL app afterwards.

1. Finish step 6 above. An FPL login key can be used only once before it is replaced, so two bots must never share one.
2. Open a private browser window, sign in at [fantasy.premierleague.com](https://fantasy.premierleague.com), press **F12**, open **Console** and run:

   ```js
   JSON.parse(localStorage['oidc.user:https://account.premierleague.com/as:bfcbaf69-aade-4c1b-8f00-c1cb8a193030']).refresh_token
   ```

   Close the window without signing out. Treat this value like a password.
3. Add three script properties: `FPL_REFRESH_TOKEN` (the value, without quotes), `GITHUB_WORKFLOW_DISABLED` = `yes` and `LIVE_MODE` = `on`.

The team changes only when you tap **Review and save this team** and then **Yes, save to my real team**. To go back to practice mode, delete `LIVE_MODE`.

## Updating the script

This keeps your link and your script properties.

1. Open [`apps-script/Code.gs`](apps-script/Code.gs) on GitHub and click **Copy raw file**.
2. Open your project at [script.google.com](https://script.google.com). In the **Editor**, click inside the code, press **Ctrl+A**, then **Ctrl+V**, then **Ctrl+S**.
3. Click **Deploy > Manage deployments**, then the pencil icon (**Edit**).
4. Under **Version** choose **New version** and click **Deploy**. Do not use **New deployment**: that makes a different link.
5. Send `help` to your bot, so that Telegram shows any new buttons.

You do not need to run `setup` again.

## Good to know

- **Without a login** the bot reads your public FPL page. It cannot see transfers you made since the last deadline, and it estimates your free transfers.
- **Cost.** Everything fits the free Google limits: the clock runs every 15 minutes and usually finishes in about a second. The free Gemini tier has daily limits, and Google may use what is sent to it to improve its products. The bot sends player statistics, FPL news and your message, never keys. If Gemini is missing or busy, you still get the advice.
- **One gameweek at a time.** The old commands for planning a later gameweek or booking a chip ahead are gone.
- **Missed runs.** If a run fails, the next one tries again 15 minutes later. In rare cases, when Telegram does not confirm a message, you may get it twice.
- **Stopping.** Run `stop` from the editor.

## For developers

Edit `apps-script/src/`, then build the single file that gets pasted:

```bash
node apps-script/build.js
node --test apps-script/test/*.test.js
node apps-script/test/live.js <team id>   # prints advice from live public FPL data, sends nothing
```

`apps-script/test/make_golden.py` records what the original Python planner answers, so the port can be checked against it. The Python version in `src/fpl_agent` and its workflow stay until the switch is finished.
