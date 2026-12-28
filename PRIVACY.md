# What this server keeps

*Last updated 2026-12-28. The page served at `/privacy` on every deployment carries this text with the operator's name filled in.*

**Your Hevy API key.** Stored encrypted in Cloudflare. Only your connected app can unlock it, and only while a request is on its way to Hevy. It is never logged and never stored in the clear.

**Your name and connection details.** Your Hevy display name, one-way fingerprints of your account and key, the date you connected, and the app you used. That is how the person running the server sees who is connected, and how you reconnect later.

**Not your workouts.** Nothing from your training log is stored here; requests go to Hevy and back. One exception: your exercise list is cached for six hours so the server doesn't ask Hevy for it on every search.

## How long

One year from the day you connect, however often you use it. Your app refreshes its short-term access every seven days in the background; that doesn't extend the year. After a year the connection and the encrypted key are deleted and your assistant asks for the key again. Reconnecting an app adds a new connection and leaves the older one until it expires or you disconnect it; ask your assistant to list your connections to see them.

Disconnecting one app deletes that connection and the encrypted key stored with it. Your name, the dates you first and last connected, and the fingerprints of your account and key stay for up to a year after you last connected. Saying "disconnect from Hevy everywhere" in any app but a Cloudflare MCP portal deletes your name, those dates and the key's fingerprint too.

Either way, a note that the connection ended stays for up to a year: a one-way fingerprint of your account, the connection's id, and the time. Never your key or name.

## Who can read it

The person running this server could technically read your key while it is in use. Nobody else can read the stored copy. It is a personal project with no support promise, and Hevy doesn't make or endorse it. Hevy can change its API or cut off access to it.

## Leaving

- **Tell your assistant "disconnect from Hevy".** Removes that app's connection and its copy of your key; other apps you connected keep working. Say "disconnect from Hevy everywhere" to remove every app and every stored copy of your key, and your name with them.
- **Connected through a Cloudflare MCP portal?** It can remove only its own connection, because other people may be using it. To remove every app and your name, say "disconnect from Hevy everywhere" in another app you connected. If the portal is your only connection, connect another app first, or ask the person who runs this server to remove you.
- **Or revoke the key on [Hevy's Developer page](https://hevy.com/settings?developer).** It stops working everywhere at once; this server drops its copy the next time an app tries to use it. Your name stays for up to a year; to remove that too, disconnect everywhere first.
- Removing the connection inside Claude does not delete the stored key.
