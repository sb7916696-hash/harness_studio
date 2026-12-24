# Universal Harness Application Error Log

Generated on: 2026-11-26
Purpose: Detailed error log capturing all failures, blocks, and human interaction requirements across desktop and CLI AI applications on this machine without altering code or fixing them.

---

## 1. Desktop AI Applications Error Log

### A. Gemini Desktop
- **Type:** Desktop AI Application (Chromium/Electron)
- **Status:** BLOCKED / NEEDS HUMAN INTERACTION
- **Error / Failure:**
  ```text
  Signed out: Window displays "Sign in" and "Sign in to save activity".
  Accessibility: Without --force-renderer-accessibility, UI Automation shows only the top title bar.
  ```
- **Root Cause:** Application requires interactive Google Account login. Harness clean-room rules strictly prohibit automated typing of credentials.
- **Action Required:** Owner must manually open Gemini Desktop and sign in with their Google account.

---

### B. Freebuff Desktop
- **Type:** Desktop AI Application (Electron)
- **Status:** BLOCKED / NO MESSAGE BOX
- **Error / Failure:**
  ```text
  CDP port opened on loopback, but UI displays "Folder does not exist" when attempting new chat.
  No active composer / message input available on the initial view.
  ```
- **Root Cause:** Freebuff requires an active project folder to be selected by a human before opening an AI chat context.
- **Action Required:** Owner must launch Freebuff and select/open a valid local project directory.

---

### C. ChatGPT Desktop
- **Type:** Desktop AI Application (Electron)
- **Status:** HUMAN AUTHORIZATION LIMIT REACHED
- **Error / Failure:**
  ```text
  Application responded successfully to authorized test prompt on 2026-11-25.
  Under owner safety rule: "Apps that already got a test message are not messaged again unless I say yes in chat."
  ```
- **Action Required:** Awaiting owner prompt authorization for subsequent interactive turns.

---

## 2. CLI AI Applications Error Log

### A. Claude Code CLI (`claude`)
- **Status:** NEEDS LOGIN
- **Error Output:**
  ```text
  Not logged in - Please run /login
  ```
- **Root Cause:** CLI session token expired or not initialized.
- **Action Required:** Owner must run `claude /login` in terminal.

---

### B. Gemini CLI (`gemini`)
- **Status:** NEEDS AUTHENTICATION
- **Error Output:**
  ```text
  No authentication method found. Please set GEMINI_API_KEY environment variable or authenticate via gcloud.
  ```
- **Action Required:** Owner must configure API credentials.

---

### C. Goose CLI (`goose`)
- **Status:** NEEDS PAYMENT / CREDITS
- **Error Output:**
  ```text
  Please add credits to your account.
  ```
- **Root Cause:** Upstream LLM provider credit balance exhausted.
- **Action Required:** Owner must add account credits.

---

### D. Hermes Agent (`hermes`)
- **Status:** NEEDS PAYMENT / CREDITS
- **Error Output:**
  ```text
  HTTP 402: Insufficient credits or payment required.
  ```
- **Action Required:** Owner must top up OpenRouter / LLM credits.

---

### E. Qwen Code CLI (`qwen`)
- **Status:** NEEDS PAYMENT
- **Error Output:**
  ```text
  HTTP 404: Model unavailable for free tier, paid subscription required.
  ```
- **Action Required:** Owner must subscribe to paid tier or configure custom key.

---

### F. Cline CLI (`cline`)
- **Status:** NEEDS RE-AUTHENTICATION
- **Error Output:**
  ```text
  cline requires re-authentication.
  ```
- **Action Required:** Owner must run `cline auth`.

---

### G. Auggie CLI (`auggie`)
- **Status:** NEEDS LOGIN
- **Error Output:**
  ```text
  Please run auggie login.
  ```
- **Action Required:** Owner must run `auggie login`.

---

### H. iFlow CLI (`iflow`)
- **Status:** NEEDS LOGIN
- **Error Output:**
  ```text
  Authentication required.
  ```
- **Action Required:** Owner must authenticate session.

---

### I. Codex CLI (`codex`)
- **Status:** RATE LIMITED (HTTP 429)
- **Error Output:**
  ```text
  OpenRouter HTTP 429: Exceeded retry limit / free tier rate limit.
  ```
- **Action Required:** Awaiting free tier rate-limit window reset.

---

### J. OpenCode CLI (`opencode`)
- **Status:** FREE TIER OVERLOAD / TIMEOUT
- **Error Output:**
  ```text
  Timed out after 300,000 ms on free Zen endpoint (deepseek-v4.1-flash-free / beam-free).
  Prior run warning: "Free usage exceeded, subscribe to Go".
  ```
- **Action Required:** Free endpoint congestion or daily quota exhausted.
