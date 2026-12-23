# Security

Found a problem? Please do not open a public issue. Use **Security > Report a vulnerability** on GitHub, or write to the
address in the commit history. This is a portfolio project kept by one person, so there is no promised time for an answer.

## What it is made for

One person, on a computer that they do not share. It is not made to be reached over a network.

- The database, the API and the panel listen on 127.0.0.1 only. The API refuses other web pages, other host names (against
  DNS rebinding) and bodies over 1 MB. All values reach SQL as parameters.
- Python code written by a model runs in a Docker container without network, rights or a writable disk
  ([ADR 5](docs/adr/0005-sandbox.md)). Without Docker it does not run at all.
- The public website is made of plain files. It has no server, no forms and no tracking, and loads nothing from elsewhere.

## Known limits

- **There is no login.** Every program on the computer can use the API and approve steps, a coding assistant included.
  Approvals protect against mistakes, not against an assistant that wants to get around them.
- **The database has no password and is not encrypted.** On a computer with several accounts, the others can read and change
  it, and through it run programs as you. Do not use YediCan there, and keep passwords and keys out of goals and results.
- **Results are read again by later sessions.** If an assistant records text from an untrusted source, the next session
  reads it too. Treat it like any other text that a model did not write itself.
- **A container is not a virtual machine.** A hole in the kernel or in Docker could let code out of the sandbox.
- In Kubernetes there is no login either: the ports are open on 127.0.0.1 only, and must stay so.
