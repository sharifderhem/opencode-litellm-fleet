// Team notices in OpenCode Desktop. The server half (src/index.ts) owns the feed
// and the key; this half only asks it for notices and shows them.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const CHECK_MS = 10_000;
const REMIND_MS = 60 * 60_000; // After "Later", or if the app quit with a notice open
const KEEP_SHOWN = 200;

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Dialog = ctx.GetService("Dialog");
    const Toast = ctx.GetService("Toast");
    // Notice id -> { at: last time shown, done }. Saved, and shared by every window.
    const shown = ctx.GetService("Store").Value("shown", {});
    let focused = true;
    let busy = false;
    let current = null;

    async function call(method, input) {
        const res = await Server.RpcAsync("fleet-notify", method, input);
        if (!res.ok) throw new Error(method + " failed: " + res.status);
        return res.json.output;
    }

    function isDue(notice) {
        const last = shown.Get()[notice.id];
        if (last && (last.done || Date.now() - last.at < REMIND_MS)) return false;
        return notice.requires_ack || !notice.seen;
    }

    function mark(id, done) {
        const entries = Object.entries({ ...shown.Get(), [id]: { at: Date.now(), done } });
        shown.Set(Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, KEEP_SHOWN)));
    }

    async function check() {
        if (busy || current || !focused || Dialog.AnyOpen()) return;
        busy = true;
        try {
            const notice = (await call("list", {})).find(isDue);
            // Things may have changed while waiting for the list.
            if (!notice || !focused || Dialog.AnyOpen() || !isDue(notice)) return;
            current = notice;
            mark(notice.id, false);
            Dialog.Open("notice", { notice });
        } catch (error) {
            console.log("fleet notices:", String(error)); // Server half not ready; the next check retries.
        } finally {
            busy = false;
        }
    }

    // Closing a notice is never an acknowledgment; only the button is.
    async function finish(acknowledge) {
        const notice = current;
        if (!notice) return;
        current = null;
        Dialog.Close();
        mark(notice.id, !notice.requires_ack);
        try {
            if (acknowledge) {
                const { ok } = await call("acknowledge", { id: notice.id });
                mark(notice.id, ok);
                Toast.Show(ok
                    ? { title: "Acknowledgment received", variant: "success" }
                    : { title: "Acknowledgment pending; will retry" });
            }
            await call("seen", { id: notice.id });
        } catch (error) {
            if (acknowledge) Toast.Show({ title: "Acknowledgment not sent; you will be asked again", variant: "error" });
            console.log("fleet notices:", String(error));
        }
        await check();
    }

    ctx.AddDialog({
        id: "notice",
        title: "Team notice",
        size: "normal",
        render(view, props) {
            const notice = props.data && props.data.notice;
            if (!notice) return null;
            const button = (text, acknowledge, variant) =>
                ui.button({ text, variant, onPress: view.Handler(() => task.spawn(() => finish(acknowledge))) });
            const link = /^https?:\/\/[^\s<>]+$/.test(notice.link || "") ? notice.link : null;
            return ui.col({ w: "full", pad: 20, gap: 16 }, [
                ui.text(notice.title, { size: 16, weight: "semibold", wrap: true, w: "full" }),
                ui.col({ key: "body", w: "full", maxH: 320, scrollY: true }, [
                    ui.text(notice.body, { wrap: true, w: "full" }),
                ]),
                link && ui.markdown({ key: "link", source: "[More details](<" + link + ">)" }),
                ui.row({ w: "full", gap: 8, justify: "end" }, notice.requires_ack
                    ? [button("Later", false, "secondary"), button("Acknowledge", true)]
                    : [button("Got it", false)]),
            ].filter(Boolean));
        },
        onDismiss: () => task.spawn(() => finish(false)),
    });

    ctx.FocusChanged.Connect((value) => {
        focused = value;
        if (focused) task.spawn(check);
    });
    const timer = setInterval(() => task.spawn(check), CHECK_MS);
    ctx.Disposing.Connect(() => clearInterval(timer));
    task.spawn(check);
});
