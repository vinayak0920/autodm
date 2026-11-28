# Meta App Review pack for AutoDM

Everything needed to take the AutoDM Meta app from Development to Live for the hosted version at apavin.com/autodm. If you self-host one account, you don't need App Review: your own account works in Development mode as long as it is added under App Roles.

## URLs for the Meta dashboard

These assume `PUBLIC_URL=https://apavin.com` and `BASE_PATH=/autodm`, as set in the AutoDM Vercel project.

| Field (App dashboard) | Value |
| --- | --- |
| Instagram > API setup with Instagram login > Webhooks > Callback URL | `https://apavin.com/autodm/webhook` |
| Same section > Verify token | the `WEBHOOK_VERIFY_TOKEN` secret |
| Same section > Webhook fields | `comments` and `messages` |
| Instagram > Set up Instagram business login > Redirect URL | `https://apavin.com/autodm/oauth/callback` |
| Same section > Deauthorize callback URL | `https://apavin.com/autodm/meta/deauthorize` |
| Same section > Data deletion request URL | `https://apavin.com/autodm/meta/data-deletion` |
| App settings > Basic > Privacy policy URL | `https://apavin.com/privacy` |
| App settings > Basic > Terms of service URL | `https://apavin.com/terms` |
| App settings > Basic > App domains | `apavin.com` |

## Permissions and why AutoDM needs them

Request Advanced Access for all three.

**instagram_business_basic**
AutoDM reads the connected account's id, username, name, profile picture and account type when someone connects, so the dashboard can show which account is connected and turn away personal accounts. It also lists the account's recent posts and reels, so the person can choose which posts a rule runs on. AutoDM reads no other profile data.

**instagram_business_manage_comments**
When someone comments on the connected account's post or reel, AutoDM receives the comment through the `comments` webhook and checks it against the keywords the account owner set. If a rule matches, AutoDM can post the owner's chosen public reply under that comment. AutoDM never posts comments unprompted, and only replies to comments left on the owner's own media.

**instagram_business_manage_messages**
When a comment matches a rule, AutoDM sends one private reply to the commenter with the owner's message and link, within Instagram's 7-day window. It also replies to DMs, story replies and story mentions that match a rule, within 24 hours of the person's message. AutoDM only messages people who interacted with the account first and never starts a conversation.

## Screencast script

Record at 1080p with the cursor visible. Use a test Instagram account (the "brand" account) and a second personal account (the "fan" account), both added under App Roles > Roles > Instagram Testers and accepted from inside Instagram.

1. Open `https://apavin.com/autodm` and click Connect Instagram free. Sign in to Apavin. You land on the AutoDM dashboard.
2. Click Connect Instagram. Show the Instagram consent screen and the three permissions listed, then approve as the brand account.
3. Back on the dashboard, point at the connected account: avatar, @username, and status Active.
4. Create a rule: trigger "Comment", keyword `GUIDE`, DM text "Hey {username|there}, here is the guide", link button "Get the guide" to an https page, public reply "Sent you a DM". Save.
5. In the "Try a message" box, type "send me the GUIDE please" and show the rule matching.
6. On a phone, as the fan account, comment "GUIDE" on one of the brand account's posts.
7. Show the public reply appearing under the comment, then open the fan account's DMs and show the private reply with the button. Tap the button.
8. Back on the dashboard, open Activity and show the "sent" row for that comment.
9. Click Disconnect and confirm. Show the account gone from the dashboard.
10. End on the privacy policy page, scrolled to the Instagram data section.

In the reviewer notes, give the Apavin login for a test account, and say that AutoDM only replies to people who comment, message, reply to a story or mention the account, so a comment from a second account is needed to see it work.

## Checklist before submitting

- [ ] Privacy policy at apavin.com/privacy names Instagram data: what AutoDM stores (account id, username, encrypted access token, rules, the last 100 activity rows per account), why, how long, and how to delete it (Disconnect, or removing the app from Instagram settings).
- [ ] Deauthorize and data deletion URLs filled in as above.
- [ ] Webhook verified (the dashboard shows a green tick) and fields `comments` and `messages` subscribed.
- [ ] Business verification complete (reuse Apavin's, already done for WhatsApp).
- [ ] Test brand and fan accounts added under Instagram Testers and accepted in Instagram.
- [ ] On the brand account: Settings > Messages and story replies > Message controls > Connected tools > Allow access to messages is on.
- [ ] App icon, category and contact email set under App settings > Basic.
- [ ] Screencast uploaded for each permission (the same video covers all three).
- [ ] After approval: switch the app to Live.

## Before launch (not App Review)

AutoDM's Vercel project has its environment variables (`IG_APP_ID`, `IG_APP_SECRET`, `WEBHOOK_VERIFY_TOKEN`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `SSO_SECRET`, `MONGODB_URI`, `CRON_SECRET`, plus `PUBLIC_URL=https://apavin.com`, `BASE_PATH=/autodm`, `AUTH_MODE=sso`, `SSO_START_URL=https://apavin.com/autodm/start`), Atlas network access allows Vercel, and the Apavin Vercel project has `AUTODM_ORIGIN` set to AutoDM's Vercel URL and `AUTODM_SSO_SECRET` equal to `SSO_SECRET`.
