# Sign in with email and password; the rest is optional

The owner asked for it at the first real deploy: "i want it to be email and password, and i hope most of others are optional". This lists what was decided while building it, and what it costs if wrong.

## Approaches

1. **Offer each step at setup, with a way past it (chosen).** Setup still shows the authenticator and the recovery kit once, when they are easiest to deal with, and nothing blocks.
2. Finish setup right after the password and leave everything else to Settings. Shorter, but nobody would then see the recovery kit, which a lost VPS needs.
3. Remove two-factor authentication. Less code, but the dashboard is on the internet and can delete every database.

## Decisions

1. **The setup token stays required.** Without it, the first visitor to a new install would own it.
2. **Passwords stay at 12 characters or more.** With two-factor authentication off, the password and the throttle (5 tries in 15 minutes per address) are the only protection. The setup page and Settings → Account both say so.
3. **The email is only a name to sign in with.** Its shape is checked; nothing is sent to it, so there is no reset by email (`basalt reset-admin` does that). Capitals and spaces around it don't matter.
4. **Login asks for the code in a second step.** This tells someone who has the password that it is right, which the single form with one general error did not. Every site with a second step does the same. The first step still counts as a try until the whole sign-in succeeds, so it buys no extra guesses at the code.
5. **Turning two-factor authentication off takes the password**, like the other account changes, not a code. It also deletes the recovery codes. Turning it on again pairs a new authenticator and gives new codes.
6. **An account from before this keeps its username and its two-factor authentication** (migration 009). The Email box on the login page takes the username. It can't be changed to an email in Settings; `basalt reset-admin` starts over.
7. **The authenticator's secret is stored even while it is off**, encrypted as before. Startup uses it to notice a wrong `BASALT_SECRET_KEY` on old installs.
