## Change Ask the Map

Ask the Map sends your question to [the Genie space](ws:genie) and shows the
answer on the map. When the answer is a list of customers, they become the
map's focus. Each answer has a **How Genie got this** panel with Genie's
reasoning, the tables it used and its SQL, so you can check how it got there.
👍 and 👎 are saved on the Genie message, so they show up in the space's
monitoring along with questions asked in Genie directly.

### Where the space is defined

The space is code: `app/setup/01_create_genie_space.py` in the repo. It
holds:
- the list of tables (`CURATED`, at most 50 objects including
  `app_focus_set`);
- a short set of instructions;
- named filters, such as *payment-stressed*;
- example SQL for the joins foreign keys can't express;
- the benchmark questions.

The meaning of each table and column comes from its Unity Catalog comment,
not from the instructions. Write it there, in the curated SQL, and it
reaches Genie, the Data Model view and Catalog Explorer at once.

[The Genie space job](ws:job/app_genie_space) applies the file:

```bash
databricks bundle run app_genie_space -t <target> -p <profile>
```

This **replaces** the space's tables, instructions, examples and benchmarks.
Anything you changed in the Genie UI is lost. Try changes in the UI if you
like, then copy them into the file.

### Check it

The space's **Benchmarks** tab runs the benchmark questions and compares
Genie's answers with the expected ones. Run it after any change to the space or to
table comments. Rerun the job above after a deploy that changes the file.
A space that's older than the repo file answers from fewer tables.

### Who can use it

In `sp` mode, the app's service principal needs **CAN RUN** on the space;
the job grants it. In `obo` mode the job grants it to `viewer_grantee`
instead. If Ask the Map returns a 403, see
[When something's wrong](doc:troubleshooting).
