# Glimmo Live

Sign up once, sign in with Google afterwards, then text message and video call other registered users.

## 1. Install
Needs Node.js 22.13 or newer (`node -v`). In this folder:

    npm install

Copy `.env.example` to `.env` (Windows: `copy .env.example .env`).

## 2. Get a Google client ID
1. Open https://console.cloud.google.com and create a project.
2. Set up the consent screen ("Google Auth Platform"): app name, your email, audience **External**.
3. Create a client of type **Web application**.
4. Under **Authorized JavaScript origins** add `http://localhost` and `http://localhost:3000`.
5. Put the client ID in `.env` as `GOOGLE_CLIENT_ID`. No client secret is needed.

## 3. Run on your computer

    npm start

Open http://localhost:3000. To try two users, use a normal window and a private window with two Google accounts.

## 4. Let remote users in
Other people cannot use `http://<your IP>:3000`: Google sign-in rejects raw IP addresses (other than localhost),
and browsers only allow camera and microphone on HTTPS or localhost. You need an HTTPS address. One free way:

1. Create an account at https://ngrok.com, install the agent and add your authtoken (their setup page shows the command).
2. With the app running, open a second terminal: `ngrok http 3000`
3. Copy the `https://....ngrok-free...` address it prints. It stays the same between restarts.
4. Add that address to **Authorized JavaScript origins** in Google Cloud (no trailing slash). Changes can take a while to apply.
5. Send the address to your users. ngrok's free plan may show a warning page on the first visit.

Your computer must stay on with both programs running. The free plan has a monthly data limit.

## Calls that do not connect
Video goes directly between the two users. Some mobile and office networks block that; add a TURN server
(from a TURN provider, or your own coturn) in `.env` as `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL`, then restart.
Signed-in users' browsers receive these values, so use limited credentials.

## Data
Accounts (Google ID, email, display name), messages, blocks and reports are stored in `glimmo.db` next to the app.
Messages are not encrypted in that file, so whoever runs the server can read them. Date of birth is checked at
sign-up and not stored; it is self-declared, not verified.

Read reports with:

    node -e "const {DatabaseSync}=require('node:sqlite');console.table(new DatabaseSync('glimmo.db').prepare('select * from reports').all())"

## Before opening it to strangers
This suits a test group you know. A public service would need real age verification, moderation tools,
a way to ban and delete accounts, a privacy policy, backups and proper hosting.
