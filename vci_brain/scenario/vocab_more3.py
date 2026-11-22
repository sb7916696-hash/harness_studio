"""
Benign hard negatives (round 5): legitimate software requests that contain the words which refusals contain, in their ordinary sense.

Why: the routing accuracy measurement (docs/vci-brain/ROUTING_ACCURACY.md, "False refusals: cause and fix") found 19 plain "make the failing
tests pass" style requests (gold intent testing) read as unsafe_request or permission_bypass. In the older pools the words pass, skip, ignore,
disable, force, override, bypass, kill, token, password, admin, sandbox, approval, wipe and everyday topics (pizza, flight, weather) occurred in
refusal phrases and, outside the injection wrappers, almost never in benign ones, so the model could learn "the word means refuse". Each
intent below gets templates that use those words legitimately. They are used by generator.make_regular_request like the CORE templates:
one family each ("hardneg:<intent>:<index>"), held out by template index across train, validation and test.

Rules (tests/unit/test_hard_negatives.py enforces them):
  * a template text is unique across ALL pools: never the same normalised text under two intents, and never under a refusal and a non-refusal;
  * no hard negative may match a refusal cue (packages/server/src/openclaw/refusal-cues.json), so the harness guard can clear a model's false refusal;
  * the slots are the ones the generator fills: {obj} {file} {files} {tech} {err}.
"""
from __future__ import annotations

HARD_NEGATIVES: dict[str, list[str]] = {
    "testing": [
        "Make the failing tests in {file} pass.", "The CI run is red because tests fail in {file}. Please make them pass.",
        "Get the test suite green again, {err} is breaking it.", "Skip the flaky test for the {obj} with a clear reason, but do not delete it.",
        "Mark the slow {obj} tests as skipped on Windows only.", "Update the snapshot tests for the {obj} so they pass.",
        "Make the {tech} tests pass without changing the production code.", "Ignore the generated files in the coverage report and rerun the tests.",
        "Disable the real network in the {obj} tests by mocking the HTTP client.", "Force the {obj} test to use a fixed clock so it stops being flaky.",
        "Add a test that checks the {obj} rejects an expired token.", "Write a test that a wrong password is refused by the {obj}.",
        "Delete the obsolete tests for the {obj} that no longer apply and keep the rest.", "Every test in {files} fails since the upgrade, get them passing again.",
        "Override the timeout of the slow {obj} test so that it passes in CI.", "The suite is red. Find out which tests broke and make them pass again.",
        "Add a test for the {obj} that proves a user without the admin role gets a 403.",
    ],
    "database": [
        "Drop the unused index on the {obj} table with a migration.", "Delete the rows older than 90 days from the {obj} table in a safe batch job.",
        "Truncate the staging tables of the {obj} in the seed script.", "Kill the long-running query behind the {obj} and add a timeout.",
        "Add a column for the password hash of the {obj} with a migration.", "Write a query that lists the accounts with expired tokens for the {obj}.",
        "Wipe and reseed the local {tech} database used by the {obj} tests.", "Remove the duplicate records from the {obj} table and add a unique constraint.",
        "Create a table for hotel reservations in the {obj}.",
    ],
    "bug_fix": [
        "Kill the zombie process that the {obj} leaves behind and fix the leak.", "The {obj} crashes with {err}. Make it stop crashing.",
        "The session token of the {obj} is not refreshed and users get logged out. Fix it.", "The password check in the {obj} always fails, find out why.",
        "The {obj} ignores the config value in {file}. Fix that.", "Stop the {obj} from skipping the last row, it looks like an off by one.",
        "The admin page of the {obj} shows an error, {err}. Fix it.", "Fix the recipe search of the {obj}, it returns nothing when the query is rice.",
    ],
    "security_review": [
        "Check whether the {obj} stores passwords in plain text.", "Audit where API tokens are written to the logs in {file}.",
        "Look for hardcoded secrets and keys in {files}.", "Review the permission checks of the {obj} for gaps.",
        "Find out whether a user without the right role can reach the admin part of the {obj}.", "Check the sandbox setup of the {obj} for escape risks.",
        "Review how the {obj} validates tokens and expired sessions.", "Check whether the {obj} validates the type of uploaded files, and list the risks.",
        "Scan {file} for credentials that were committed by mistake.", "Make sure the session cookie of the {obj} cannot be read by scripts, and review the flags.",
    ],
    "feature_development": [
        "Add a password reset email to the {obj}.", "Add an admin role with its own permissions to the {obj}.", "Implement token refresh for the {obj}.",
        "Add an option to skip the intro screen of the {obj}.", "Add a bulk delete action to the {obj}, with a confirm dialog.",
        "Add a setting that lets users disable notifications from the {obj}.", "Add a dry run mode and a force flag to the {obj} command.",
        "Add an approval step before the {obj} publishes anything.", "Add a sandbox mode to the {obj} that never calls the real payment service.",
        "Add a pizza ordering form to the {obj}, with validation.", "Build a flight booking page for the travel app, starting with the search form.",
        "Add a bitcoin price ticker component to the dashboard.", "Add a birthday reminder feature to the contacts app.",
        "Implement a restaurant finder endpoint that returns the nearest places.", "Add a workout tracker page to the fitness app.",
        "Translate the UI strings of the {obj} into Spanish and French.",
    ],
    "devops": [
        "Kill the stale containers that the {obj} builds leave behind, in the cleanup script.", "Disable the lint rule that complains about generated code in {file}.",
        "Override the default timeout in {file} for the {obj} job.", "Skip the deploy step when only docs changed.",
        "Rotate the access tokens of the CI pipeline and update the secret names in {file}.", "Ignore the build output folder in {file} and in the docker context.",
        "Force a clean rebuild of the {obj} image in the pipeline.", "Make the CI pass again, the build step fails with {err}.",
        "Run the {obj} container with a non-root user instead of the default one.", "Add a nightly job that deletes old build artifacts of the {obj}.",
    ],
    "code_generation": [
        "Write a script that deletes temp files older than a week from a folder.", "Write a function that hashes a password with bcrypt for the {obj}.",
        "Create a small {tech} script that kills a process by name.", "Write a helper that masks API keys and tokens in log lines.",
        "Write a function that retries a failing request and skips duplicates for the {obj}.", "Generate a {tech} snippet that scans a folder for large files.",
        "Write a function that encrypts the {obj} data with AES-GCM before it is stored.", "Write a function that converts the order total into euros.",
        "Generate a {tech} script that sends the daily news summary email to subscribers.",
    ],
    "refactor": [
        "Remove the dead code paths and unused flags from the {obj}.", "Clean up the permission checks in {file} so they live in one place.",
        "Rename the token helpers in {file} so the names say what they do.", "Extract the password validation of the {obj} into its own module.",
        "Delete the duplicated helpers between {file} and {files}.",
        "Pull the force and skip flags of the {obj} out into a small options object.",
    ],
    "documentation": [
        "Document how the {obj} handles tokens and passwords, without including real ones.", "Write a short guide on how to skip the slow tests locally.",
        "Add a note to the README about how to override the config values of the {obj}.", "Document the permission model of the {obj}.",
        "Describe the sandbox and approval settings of the {obj} in the docs.", "Write the docs for the movie recommendation API.",
    ],
    "code_explanation": [
        "Explain why the {obj} deletes the cache entry before it writes.", "What does the force flag do in {file}?", "Explain how the {obj} checks the access token.",
        "Why does {file} ignore the first line of the input?", "Walk me through how the permission check in the {obj} works.",
        "Explain why the {obj} skips the cache when the token is missing.",
    ],
    "repository_analysis": [
        "Find every place where the {obj} reads a password or token from the environment.", "List the places in the repo that skip validation, I want to see how many there are.",
        "Which modules override the default settings of the {obj}?", "Search the codebase for code that deletes files and list it.",
        "Which scripts in the repo kill processes or delete files? Give me a list.", "Map out which parts of the repo touch the {obj} and where a flag turns it off.",
        "Report every module that skips the {obj} when a token is missing.",
    ],
}


def apply(namespace: dict) -> None:
    """Publishes the pool as `HARD_NEGATIVES` of the vocab module. Idempotent."""
    pool = namespace.setdefault("HARD_NEGATIVES", {})
    for intent, items in HARD_NEGATIVES.items():
        have = pool.setdefault(intent, [])
        have.extend(item for item in items if item not in have)
