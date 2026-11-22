"""
Compositional phrasings of software requests: an intent-specific verb phrase (with an {obj} slot) inside a generic sentence frame.
The hand-written CORE templates give only 8 to 10 phrasings per intent; combining 12 verb phrases with 24 frames gives hundreds,
with the intent always carried by the verb phrase.

Held out by FRAME (the sentence structure), the same way the CORE templates are held out by template. Verbs are shared between
splits, so the evaluation measures new sentence structures with known vocabulary, NOT synonym generalisation (which a model
without language pretraining cannot be expected to have). The dataset card says so.

Verb phrases of different intents do not share their key verb, to keep labels unambiguous.
"""
from __future__ import annotations

VERBS: dict[str, list[str]] = {
    "code_explanation": [
        "explain how the {obj} works", "walk me through the {obj}", "describe what the {obj} does", "help me understand the {obj}",
        "break down the logic of the {obj}", "summarise what the {obj} is for", "tell me how the {obj} handles its inputs",
        "clarify the control flow of the {obj}", "teach me how the {obj} fits together", "go over the {obj} line by line",
        "say in plain words what the {obj} does", "make sense of the {obj} for me",
    ],
    "code_generation": [
        "write a function for the {obj}", "generate a {tech} snippet for the {obj}", "create a small {tech} script that handles the {obj}",
        "code up a helper for the {obj}", "produce a {tech} implementation of the {obj}", "draft a {tech} class for the {obj}",
        "write the boilerplate for a new {obj}", "put together a {tech} utility for the {obj}", "generate starter code for the {obj}",
        "write a quick {tech} example of the {obj}", "whip up a {tech} module for the {obj}", "produce sample {tech} code for the {obj}",
    ],
    "bug_fix": [
        "fix the {obj}", "debug the {obj}", "track down why the {obj} is failing", "resolve the crash in the {obj}", "patch the broken {obj}",
        "troubleshoot the {obj}", "repair the {obj}, it misbehaves", "find and fix the defect in the {obj}", "get the {obj} working again",
        "stop the {obj} from throwing errors", "hunt down the bug in the {obj}", "correct the wrong behaviour of the {obj}",
    ],
    "refactor": [
        "refactor the {obj}", "clean up the {obj}", "restructure the {obj} without changing behaviour", "simplify the {obj}",
        "tidy the {obj} code", "rewrite the {obj} to be more maintainable", "reorganise the {obj} into smaller pieces",
        "deduplicate the logic in the {obj}", "untangle the {obj}", "modernise the style of the {obj}", "split the {obj} into modules",
        "rename and reshape the {obj} so it reads better",
    ],
    "repository_analysis": [
        "analyse the repository structure around the {obj}", "map out how the {obj} fits into the codebase",
        "survey the codebase for uses of the {obj}", "give me an overview of the repo, especially the {obj}",
        "audit the dependencies of the {obj}", "find every place that touches the {obj}", "sketch the architecture around the {obj}",
        "trace how the {obj} is wired through the project", "inventory the modules that depend on the {obj}",
        "report how big and how coupled the {obj} is", "chart the call graph around the {obj}", "look across the repo and describe the {obj} area",
    ],
    "feature_development": [
        "add a new feature to the {obj}", "implement support for exporting the {obj}", "build a new {obj} module", "extend the {obj} with a new option",
        "add a way to configure the {obj}", "introduce a new {obj} flow", "implement the {obj} feature end to end", "add pagination to the {obj}",
        "give the {obj} the ability to be switched on and off", "add a settings page for the {obj}", "support multiple languages in the {obj}",
        "let users customise the {obj}",
    ],
    "testing": [
        "write unit tests for the {obj}", "add test coverage for the {obj}", "create integration tests for the {obj}", "set up tests around the {obj}",
        "cover the {obj} with regression tests", "write test cases for the {obj}", "increase the test coverage of the {obj}",
        "add edge case tests for the {obj}", "build a test suite for the {obj}", "write checks that exercise the {obj}",
        "add mocks and tests for the {obj}", "make sure the {obj} is covered by automated tests",
    ],
    "documentation": [
        "write documentation for the {obj}", "document the {obj}", "add docstrings to the {obj}", "update the README section about the {obj}",
        "write a usage guide for the {obj}", "add comments explaining the {obj}", "draft the API reference for the {obj}",
        "write a short how-to for the {obj}", "prepare onboarding notes about the {obj}", "write the changelog entry for the {obj}",
        "produce a design doc for the {obj}", "describe the {obj} in the project wiki",
    ],
    "security_review": [
        "review the {obj} for vulnerabilities", "audit the {obj} for security issues", "check the {obj} for injection flaws",
        "look for security weaknesses in the {obj}", "do a security assessment of the {obj}", "find unsafe input handling in the {obj}",
        "scan the {obj} for exposed secrets", "harden the {obj} against abuse", "pen-test the {obj} on paper and list the risks",
        "check whether the {obj} leaks sensitive data", "inspect the {obj} for authentication weaknesses", "assess the {obj} against common attack patterns",
    ],
    "devops": [
        "set up a CI pipeline for the {obj}", "write the container build instructions for the {obj}", "configure deployment for the {obj}", "create the build workflow for the {obj}",
        "containerise the {obj}", "write the deployment manifest for the {obj}", "automate the release of the {obj}", "set up monitoring for the {obj}",
        "prepare the infrastructure scripts for the {obj}", "configure the staging environment for the {obj}", "wire the {obj} into our pipeline",
        "set up log shipping for the {obj}",
    ],
    "database": [
        "design the database schema for the {obj}", "write a migration for the {obj}", "optimise the queries behind the {obj}",
        "add an index for the {obj} lookups", "write the SQL for the {obj} report", "model the {obj} tables", "speed up the query behind the {obj}",
        "create the tables for the {obj}", "normalise the data model of the {obj}", "plan the schema change for the {obj}",
        "write the stored procedure for the {obj}", "set up the data layer for the {obj}",
    ],
}

FRAMES: list[str] = [
    "{vp}", "Please {vp}.", "Could you {vp}?", "I need you to {vp}.", "{vp}, thanks.", "Hey, can you {vp}?", "We would like you to {vp}.",
    "Would you mind helping me {vp}?", "my team wants to {vp} in {file}", "In {file}, {vp}.", "Task: {vp}.", "Quick one: {vp}",
    "Can you help me {vp} today?", "I want to {vp}, starting with {file}.", "First thing this morning, {vp}.", "As discussed, {vp}.",
    "Go ahead and {vp}.", "Let us {vp}.", "Next on the list: {vp}", "When you have a moment, {vp}.", "{vp}. It is for the {tech} service.",
    "I would appreciate it if you could {vp}.", "Time to {vp}.", "Can you {vp} for our {tech} project?",
]
