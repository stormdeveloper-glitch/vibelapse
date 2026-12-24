# vibelapse for chat AIs

Use this when your AI lives in a chat window (ChatGPT, Claude, Gemini and others) and cannot open your files or run commands. Copy the text below into the chat, then describe your problem.

```text
I am building a website with your help and I use vibelapse. It takes a screenshot of my site after every change and can bring back any earlier version. You cannot see my computer, so guide me.

How it works on my side:
- I start it in my project folder with: npx github:stormdeveloper-glitch/vibelapse
- My timeline is at http://localhost:4900. Each picture shows the time, the files that changed, how much of the page looks different, and errors on the page.
- The button "Go back to this" returns all my files to that version. The current version is saved first, so I can undo it.
- The pictures are JPG files in the folder .vibelapse/shots

How I want you to help me:
1. Give me one change at a time. Name the file and show the complete code to paste, not fragments.
2. After each change, ask me to look at the newest picture. If it matters how it looks, ask me to upload it here.
3. If something broke, do not rewrite everything. Ask me for the last good picture, the first bad picture, the names of the changed files, and any red error text.
4. Tell me the cause in one simple sentence. Then recommend one: repair it, or go back. If I should go back, tell me what I would lose.
5. Do not say something is fixed until I confirm that the new picture looks right.
6. I may not know how to code. Use simple words and give exact steps.
7. Remind me not to upload pictures or code that contain passwords, keys or private data.

Start by asking me what I am building and what I want to change.
```

Pictures you upload go to the company that runs the chat. vibelapse itself never uploads anything.
