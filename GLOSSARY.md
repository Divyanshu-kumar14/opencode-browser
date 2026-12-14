# OpenCode Browser

A plugin that lets an AI agent perceive and act in a real browser while a person may be watching or using the same browser.

## Language

**Agent tab**:
A browser tab owned by one session: the tabs it opened or was given, including popups it caused. A session never sees or acts on another session's tabs or the user's own tabs.
_Avoid_: shared tab, active page

**HUD**:
The agent's visible presence on a page: the current step (or "Thinking…" while the agent plans), a virtual cursor, click ripples, and the Stop button. It appears only on tabs the agent is using.
_Avoid_: overlay, status bar, toolbar

**Hand-off**:
The agent giving a tab to the user for a step only the user should do, such as signing in or solving a CAPTCHA. The tab says "Your turn" until the agent acts again.
_Avoid_: pause, wait, takeover

**Take over**:
The user pressing Stop on the HUD. The agent's session is interrupted and the tab returns to manual control.
_Avoid_: unlock, pause, cancel

**SoM overlay**:
The numbered badges painted on a page only while a screenshot is taken, so the agent can refer to elements by number.
_Avoid_: annotations, labels

**AX fallback**:
The accessibility-tree path that puts controls from visible cross-origin iframes and closed shadow roots into the element map, so an embedded widget is actable by number without reading its document.
_Avoid_: CDP indexing, cross-origin crawl

**Route**:
A per-tab mock rule (`browse_route`): requests whose URL matches a pattern are fulfilled with a canned response, aborted, or delayed, so a page's error, slow and offline states can be tested. Rules never override the site rules.
_Avoid_: interceptor, stub, proxy

**Storage state**:
A named snapshot of the profile's cookies and localStorage (`browse_state`), saved to an owner-only file so a signed-in session can be restored or swapped for another account's snapshot. Loading replaces the current cookies/localStorage of every agent tab.
_Avoid_: session dump, cookie jar, backup

**Trace**:
A Playwright recording (`browse_trace`) of the browser context — per-action screenshots, DOM snapshots, network and console — saved as an owner-only zip for the Trace Viewer when a flow is flaky or times out.
_Avoid_: video, replay, recording
