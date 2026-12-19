# Agent portal → InfyMeet: signed links

Agents have no InfyMeet login. The InfyMeet API protects the agent endpoints
(customer info, assigned technicians, ticket documents, ticket invites, video
call requests) with a key shared between the agent portal and the API:
`AGENT_PORTAL_API_KEY`.

The key never goes to a browser. The portal uses it to **sign the link** it
opens for the agent; InfyMeet swaps a valid signature for a 12-hour token that
works for that one service call and its ticket only.

## What the portal changes

Today the portal opens:

```
https://meetings.infyshield.com/startMeetingpage/?qu=<QU>&userid=<USERID>&mode=AGENT
```

It adds two parameters:

| Parameter | Value |
|-----------|-------|
| `exp` | When the link stops working, Unix time in **seconds**. Use now + 10 minutes. At most 24 hours ahead. |
| `sig` | `hex( HMAC-SHA256( key = AGENT_PORTAL_API_KEY, message = "<QU>|<USERID>|<exp>" ) )`, lowercase hex |

The message is the three values exactly as they appear in the link, before
URL-encoding, joined with `|`.

Make the link when the agent clicks, not when the page renders, so `exp` is
short. The agent keeps working after `exp` passes: the token covers reloads and
the move into the meeting.

### C# (.NET Framework 4.6+ and .NET Core)

```csharp
using System;
using System.Security.Cryptography;
using System.Text;

static string InfyMeetAgentLink(string baseUrl, string qu, string userId, string sharedKey)
{
    string exp = DateTimeOffset.UtcNow.AddMinutes(10).ToUnixTimeSeconds().ToString();
    string sig;
    using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(sharedKey)))
    {
        byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(qu + "|" + userId + "|" + exp));
        sig = BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
    }

    return baseUrl + "/startMeetingpage/?qu=" + Uri.EscapeDataString(qu) +
           "&userid=" + Uri.EscapeDataString(userId) + "&mode=AGENT" +
           "&exp=" + exp + "&sig=" + sig;
}
```

### Node.js

```js
const crypto = require('crypto');

function infyMeetAgentLink(baseUrl, qu, userId, sharedKey) {
  const exp = String(Math.floor(Date.now() / 1000) + 10 * 60);
  const sig = crypto.createHmac('sha256', sharedKey).update(`${qu}|${userId}|${exp}`).digest('hex');
  const params = new URLSearchParams({ qu, userid: userId, mode: 'AGENT', exp, sig });
  return `${baseUrl}/startMeetingpage/?${params}`;
}
```

## Server-to-server calls

If the portal's own **server** calls these endpoints, it can send the key
itself in an `X-Api-Key` header instead. Never put it in a page or a link.

## Rolling it out

1. Deploy InfyMeet with `AGENT_PORTAL_API_KEY` empty. Nothing changes yet (the
   API logs a warning at startup that the endpoints are open).
2. Generate a key, e.g.
   `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`,
   and give it to the portal.
3. The portal starts adding `exp` and `sig`. InfyMeet ignores them while the
   key is unset, so this can ship any time after step 1.
4. Set `AGENT_PORTAL_API_KEY` in InfyMeet's `.env.production` and restart. From
   then on, unsigned links get no customer or ticket data.

## What changes for people on the call

- **Agents** (signed link): no change.
- **Customers, technicians and ASCs** opening an invite: they still join the
  meeting. Their name is no longer filled in from the ticket; they type it.
- **`/Documents/...` files** need the key or an agent token. A page that links
  browsers straight to these files will need to fetch them through its server
  with `X-Api-Key`.
- **`GET /person-info/user?email=&mobile=`** looks up other users only with the
  key; a signed-in InfyMeet user gets their own record.
