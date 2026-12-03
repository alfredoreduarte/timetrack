---
title: "Privacy Policy"
description: "What Trackr collects, why, who processes it, how long it's kept and how to delete it. Never your prompts or code."
updated: "December 3, 2026"
---

Trackr is a time tracker for developers who work with AI agents. This policy explains what we collect, why, and what you can do about it. The short version: we keep what's needed to track and bill your time, we never receive your prompts or code, we don't sell or share your data for advertising, and you can delete everything yourself.

## What we collect

**Your account.** Your name, email address and a hashed password (we can't read it). Your preferences, such as your default rate, currency and idle timeout.

**Your time data.** Projects, tasks, rates, time entries, timers and their segments, and the notes you or your agents add. This is the core of the service.

**Invoices.** The details you put on them (your name or business, address, tax id and payment instructions, and your clients' billing details) and the invoices you issue, each a copy of its lines and totals as issued.

**What the Claude Code plugin, the Codex hooks and other agents send.** With each event of an agent session: the session id, the event name (session started, activity, session ended), which agent it is (Claude Code or Codex), how the session was opened (new, resumed, cleared, compacted or forked), the working folder path, and the repo's git remote URL (with any credentials stripped) and branch. The importer adds message timestamps and token counts per model, so time and API-equivalent cost can be calculated. **We never receive your prompts, the agent's replies, tool input or output, or the contents of your files.**

**Billing.** If you subscribe, Stripe handles the payment. We store your Stripe customer and subscription ids and your plan status, never your card details.

**Technical data.** Our servers record IP addresses and request details in their logs, to keep the service secure and to fix problems.

## How we use it, and why we're allowed to

- **To run the service** you signed up for: track time, build timesheets and share links, and show you reports. This is needed to perform our contract with you.
- **To bill you** for a paid plan and manage your subscription: contract, and our legal obligation to keep accounting records.
- **To keep the service secure,** prevent abuse and fix problems: our legitimate interest in a safe, working service.
- **To answer you** when you contact us, and to tell you about important changes to the service or these policies: contract and legitimate interest.

We don't sell your data, we don't use it for advertising, and we don't use third-party analytics, ad trackers or third-party fonts.

## Cookies and local storage

The landing site sets no cookies. The web app keeps your sign-in token and profile in your browser's local storage so you stay signed in; signing out removes them. It also remembers there your setup-checklist progress: whether you've finished or hidden it, and whether you've exported a timesheet. Deleting your account clears that in the browser you delete it from.

## Who processes it for us

We use a small number of providers to run the service, each only for its own part:

- **DigitalOcean** hosts the servers and the database.
- **Stripe** processes payments and subscriptions.
- **An email delivery provider** sends account emails such as password resets.

Your data may be processed in countries other than yours, including the United States. Where the law requires it, we rely on safeguards such as the providers' standard contractual clauses.

We share data otherwise only when the law requires it, or to protect the rights and safety of our users or the service. Share links you create are visible to anyone who has the link, until you revoke them.

## How long we keep it

We keep your data while your account exists. When you delete your account from **Settings**, your projects, entries, timers, notes, invoices, API keys, share links and account details are deleted right away, and your Stripe customer record is deleted, which cancels any subscription. Copies of the database made before software updates can still contain deleted data for up to 90 days, after which they're deleted. Server logs, which include IP addresses, are rotated, so older entries are deleted as new ones are written.

## Your rights

You can:

- **See and export** your data: the **Timesheet** page exports CSV and Markdown (the Free plan covers the last 14 days), and you can ask us for a full copy of everything.
- **Correct** it in the app, or ask us to.
- **Delete** your account and all of its data from **Settings → Account → Delete account**.
- **Object** to how we use your data, or ask us to restrict it.

If you live in the EU, the UK or a similar jurisdiction, you can also complain to your data protection authority.

## Security

Passwords are hashed with bcrypt. API keys and share link tokens are stored in the database only as hashes; a share link's address can still show up in our rotated request logs, like any web address. All traffic uses HTTPS. No system is perfectly secure, but we take care to keep your data safe, and we'll tell you without undue delay if a breach affects you.

## Children

Trackr isn't meant for anyone under 16, and we don't knowingly collect their data.

## Changes

If we change this policy in a meaningful way, we'll tell you by email or in the app before the change takes effect.

## Contact

For privacy questions or requests, see [Support](/support).
