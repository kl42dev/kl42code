# Captains

A captain is a thread that runs other threads for you. You tell it what you want, it starts and
checks the threads that do the work, and it writes to you when there is something to say or decide.
Use one when a task splits into several threads that you don't want to follow one by one.

Turn on **Captains** in **Settings → Labs**. It is set for each environment. Captains are available
on web and desktop.

## Start a captain

- Send `/captain` followed by what you want in a new thread, or in a thread you already have.
- Run **New captain in** your project from the command palette.
- Choose **Make captain** from a thread's menu while the agent is not working.

Earlier messages stay when a thread becomes a captain. To turn it back into an ordinary thread,
choose **Stop being captain**. Every thread it took over from you then returns to the sidebar.

## Talk to a captain

A captain's chat shows only what you and the captain wrote to each other, plus the questions it asks
you. Below the last message you see how its threads are doing. You can write at any time: a message
reaches the captain at once, even while it works.

To see everything it did, choose **Show captain activity** in the thread details.

[Active prompts](./composer.md#active-prompts) on a captain apply to the threads it starts, not to
the captain.

## Follow its threads

The thread details of a captain list its threads, with those that wait for you first. Open one to
answer its question, approve a command, or write to it directly. **Ask the captain**, above that
thread's composer, takes the thread to the captain's chat as context.

## Hand over a thread and take it back

Drag a thread onto the captain in the sidebar, or choose **Move to** the captain from the thread's
menu. Both must be in the same environment. The thread leaves the sidebar and the captain runs it
from then on.

To take it back, choose **Remove from captain** in the captain's thread details or in the thread's
own menu. Both moves can be undone for five seconds.

## Stop a captain

**Stop** ends the captain's turn and stops every thread it runs. Nothing continues until you write
again. `Esc` does not stop a captain, so you can't do it by accident.
