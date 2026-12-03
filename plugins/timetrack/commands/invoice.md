---
description: Issue a numbered invoice for a client project and period, and link to it
argument-hint: "[project name] [period, e.g. last month | 2026-03 | this week]"
allowed-tools: mcp__plugin_timetrack_timetrack__list_projects, mcp__plugin_timetrack_timetrack__timesheet, mcp__plugin_timetrack_timetrack__create_invoice, mcp__plugin_timetrack_timetrack__list_invoices
---
Issue a TimeTrack invoice for: $ARGUMENTS

1. Find the client project with `list_projects`. If none is named or the name matches more than one, ask which one; don't guess.
2. Work out the period (default: last month) as local dates, YYYY-MM-DD, in the user's timezone if you know it.
3. Show a one-line preview from `timesheet` for that project and period (billed time and amount), then call `create_invoice` with the project id, the dates and the timezone.
4. If it says earlier invoices bill the start of the period and gives a time to continue from, tell the user and, if they want the rest billed, call `create_invoice` again with `continue: true`. If another invoice bills part of the period any other way, tell the user which one and stop. Only use `allowOverlap: true` if they say to bill that time again.
5. Reply with the invoice number, the period it bills (from the result, which can start later than asked), the total, the due date and its link, where they can print it or save it as a PDF.
