# Calendar setup

The calendar widget shows everyone's calendars on one screen, each person in their own color, and tapping a
name hides or shows that person's events. There are two ways to add a calendar, and you can mix them:

- **Google sign-in (recommended).** Each person signs in with their Gmail once. The display then shows changes
  within a minute, and you can **add, edit and delete events** and **enter a month of work shifts** from the
  touchscreen. Set up once below, under [Google sign-in](#google-sign-in).
- **A secret iCal link.** Read-only, and Google only refreshes these every few hours. Good for calendars that
  can't sign in, such as a work account whose admin blocks it, a school schedule or a sports team. See
  [iCal links](#ical-links).

## Google sign-in

### 1. Create the Google client (once, about 10 minutes, free)

1. Go to [console.cloud.google.com](https://console.cloud.google.com), signed in with any Gmail, and create a
   project (top bar, project picker, **New project**, name it `PiDisplay`).
2. **APIs & Services → Library**: search **Google Calendar API** and click **Enable**.
3. **Google Auth Platform** (or **APIs & Services → OAuth consent screen**): click **Get started**. App name
   `PiDisplay`, your email for support and contact, audience **External**.
4. **Audience**: click **Publish app** so the status reads **In production**. This matters: while an app is in
   *Testing*, Google signs everyone out every 7 days. Your app stays "unverified", which is fine for a home
   display (up to 100 people can sign in).
5. **Clients → Create client**: type **Web application**, name `PiDisplay`, and under **Authorized redirect
   URIs** add exactly `http://127.0.0.1:8080/api/google/callback`. Create, and keep the window with the
   **Client ID** and **Client secret** open.
6. On the laptop, in the pidisplay folder (after deploying):

   ```powershell
   .\deploy\calendar-google.ps1 -ClientId 1234-abc.apps.googleusercontent.com   # asks for the secret
   ```

If Google's page says **Error 401: invalid_client**, Google doesn't know that Client ID. Run
`.\deploy\calendar-google.ps1` and compare the ID it prints with the one under **Clients** in Google Cloud
(same project, client not deleted), then save the right one with `-ClientId` again. A brand-new client can
also take about 5 minutes before Google accepts it.

### 2. Sign in each person

From the laptop, in the pidisplay folder, once per person:

```powershell
.\deploy\calendar-google.ps1 -Add
```

It opens Google's sign-in in the laptop's browser, linked to the display through an SSH tunnel. Pick the
account; on "Google hasn't verified this app" click **Advanced → Go to PiDisplay (unsafe)** (normal for your own
project); tick **both** calendar permissions and continue. The account appears on the display right away. Run
`.\deploy\calendar-google.ps1` alone to list who is signed in.

Signing in on the wall display itself isn't practical: Google's page can't use the display's on-screen keyboard
and the kiosk has no back button, so the display's **Sign in** button explains the laptop route (it only opens
Google there for someone with a USB keyboard plugged in).

In the person-icon sheet you can rename the person (the name shown on chips), choose which of their calendars
show (only their own calendar shows at first; shared ones such as "Family" can be switched on), pick where new
events go, reload their calendar list, or remove the account. Tokens stay only on the Pi in
`~/pidisplay-data/google-calendar.json` (mode 600), never in git or the browser.

### Adding and changing events

- The **+** on the calendar opens the new-event sheet: name, whose calendar (colored chips), all day, start and
  end (with 30 min to 12 hr shortcuts), repeat, place (suggestions while typing; anything typed is kept) and notes.
- Tap a day in the week or month view, then **Add an event on this day**, to start with that date filled in.
- Tap any event on a signed-in calendar, then **Edit** to change it or delete it. For a repeating event you
  choose "Only this one" or "All"; "All" changes the name, place and notes of the whole series.
- Changes go straight to Google (so they show on everyone's phone) and every open screen refreshes.

### Entering a month of shifts

Made for a schedule that's known about two weeks before the month starts (Ansos and similar hospital
scheduling systems have no calendar export, so this is the fast way to type it in).

1. Tap the **clock-calendar icon** on the calendar tile (or the "Enter January shifts" banner) and pick the person.
2. The first time, set up their **shift buttons**: name, the letter shown on the day, start and end time (an end
   before the start means it ends the next morning, like a 7p–7a night), or all day (for requests or PTO), a
   color, and an optional unit or hospital. It starts with Day 7a–7p, Night 7p–7a and Off request. Also pick
   which calendar the shifts go to and the reminder day.
3. It opens on next month. Tap a shift button, then **tap or drag across the days** worked. Tapping a day that
   already has that shift clears it; **Clear** clears any day. The top shows the count and hours, to check
   against the schedule.
4. Shortcuts: **Repeat last 4 weeks** copies the previous four weeks weekday for weekday (for repeating
   rotations), and **Fill rotation** paints a pattern such as 3 on / 4 off from a chosen day.
5. **Save month** shows what will be added, changed and removed, then writes ordinary Google Calendar events
   such as "Day shift" 7:00–19:00. Opening the same month later shows them again, so a swap is one tap and a save.

The painter only ever changes events it made itself (they carry a hidden tag), never anything else on that
calendar. On the reminder day (the 15th unless changed), the bell gets an "Enter February shifts" notification
and the calendar shows a banner until that month is saved.

## iCal links

### 1. Copy a calendar's secret address (on a computer, not the phone app)

1. Open [calendar.google.com](https://calendar.google.com) signed in as the calendar's owner.
2. Click the gear (top right), then **Settings**.
3. On the left under **Settings for my calendars**, click the calendar.
4. Scroll to **Integrate calendar** and copy **Secret address in iCal format** (ends in `basic.ics`).

Repeat for every calendar you want: your own, a shared "Family" calendar you own, and so on. For someone
else's account, they do these steps signed in as themselves and send you the link privately. Treat these links
like passwords: anyone with one can read that calendar. If one leaks, **Reset** next to it in Google makes a new
one. Work or school (Google Workspace) accounts may have the secret address turned off by their admin.

### 2. Add it to the Pi

From the laptop, in the pidisplay folder:

```powershell
.\deploy\calendars.ps1 -Add Dan -Url "https://calendar.google.com/calendar/ical/.../basic.ics"
.\deploy\calendars.ps1 -Add Family -Color "#ffb443" -Url "https://..."
.\deploy\calendars.ps1                 # list them and check each feed
.\deploy\calendars.ps1 -Remove Family
```

Colors are optional (a palette is used otherwise). The links are stored only on the Pi in
`~/pidisplay-data/calendars.json` (mode 600), never in git, and are never sent to the browser. You can also edit
that file directly over SSH; it looks like this, and changes apply on the next refresh without a restart:

```json
{
  "calendars": [
    { "name": "Dan", "color": "#4da3ff", "url": "https://calendar.google.com/calendar/ical/.../basic.ics" },
    { "name": "Family", "color": "#ffb443", "url": "https://..." }
  ]
}
```

## How it behaves

- **Views fit the tile**: small shows today's date and what's next, wide/tall/large show an agenda, extra large a
  week, full page a month. Pick a fixed view in the tile's ⚙ settings instead if you prefer.
- **Per-tile filter**: ⚙ → "Only these calendars" (e.g. `Dan`) makes a tile for one person.
- **Touch**: tap a name to hide/show it, an event for details, a day (week/month) for its full list, ‹ › to move
  between weeks or months; it snaps back to today after two minutes.
- **Top bar**: shows the next event in the coming 12 hours.
- **Refresh**: the Pi fetches each feed at most every 5 minutes. Google itself only updates the secret address
  every few hours, so a new or edited event can take a while to appear. If a feed fails, the last good copy stays
  on screen and a ⚠ appears next to that calendar's name.
