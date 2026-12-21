(function () {
    const STORAGE_KEY = "engilearn_ui_theme";
    const MODE_KEY = "engilearn_color_mode";
    const ROOT = document.documentElement;

    const presets = [
        { id: "nothing-os", name: "EngiLearn Core", description: "The EngiLearn black, white, and lime theme", icon: "fa-solid fa-graduation-cap" },
        { id: "glass-effect", name: "Glass Effect", description: "Soft blurred glass surfaces with charcoal and lime accents", icon: "fa-solid fa-droplet" }
    ];

    function safeTheme(id) {
        return presets.some((theme) => theme.id === id) ? id : "nothing-os";
    }

    function setTheme(id, options = {}) {
        const theme = safeTheme(id);
        ROOT.dataset.uiTheme = theme;
        if (document.body) {
            document.body.dataset.uiTheme = theme;
            document.body.classList.add("theme-engine-ready");
        }
        if (!options.preview && options.persist !== false) {
            localStorage.setItem(STORAGE_KEY, theme);
        }
        window.dispatchEvent(new CustomEvent("engilearn:themechange", { detail: { theme, preview: !!options.preview } }));
        return theme;
    }

    function safeMode(mode) {
        return mode === "dark" ? "dark" : "light";
    }

    function getSavedMode() {
        return safeMode(localStorage.getItem(MODE_KEY) || localStorage.getItem("lms_theme") || localStorage.getItem("theme") || document.body?.dataset.theme || ROOT.dataset.theme || "light");
    }

    function updateModeIcons(mode) {
        document.querySelectorAll("#themeToggle i, #adminThemeToggle i, #themeModeBtn i").forEach((icon) => {
            icon.classList.toggle("fa-moon", mode !== "dark");
            icon.classList.toggle("fa-sun", mode === "dark");
            icon.classList.remove("fa-circle-half-stroke");
        });
        document.querySelectorAll("#themeToggle, #adminThemeToggle, #themeModeBtn").forEach((toggle) => {
            toggle.setAttribute("aria-pressed", String(mode === "dark"));
            toggle.setAttribute("title", mode === "dark" ? "Switch to light mode" : "Switch to dark mode");
            const label = toggle.querySelector("span");
            if (label) label.textContent = mode === "dark" ? "Light mode" : "Dark mode";
        });
    }

    function setMode(mode, options = {}) {
        const next = safeMode(mode);
        ROOT.dataset.theme = next;
        if (document.body) document.body.dataset.theme = next;
        if (options.persist !== false) {
            localStorage.setItem(MODE_KEY, next);
            localStorage.setItem("theme", next);
            localStorage.setItem("lms_theme", next);
        }
        updateModeIcons(next);
        window.dispatchEvent(new CustomEvent("engilearn:modechange", { detail: { mode: next } }));
        return next;
    }

    function toggleMode() {
        return setMode((document.body?.dataset.theme || ROOT.dataset.theme) === "dark" ? "light" : "dark");
    }

    function bindModeToggles() {
        document.querySelectorAll("#themeToggle, #adminThemeToggle, #themeModeBtn").forEach((toggle) => {
            if (toggle.dataset.themeEngineBound === "true") return;
            toggle.dataset.themeEngineBound = "true";
            toggle.addEventListener("click", (event) => {
                event.preventDefault();
                toggleMode();
            });
        });
        updateModeIcons(getSavedMode());
    }

    async function loadDefaultTheme() {
        const host = window.location.hostname && window.location.hostname !== "0.0.0.0" ? window.location.hostname : "localhost";
        const isLocal = ["localhost", "127.0.0.1", "::1"].includes(host);
        const candidates = isLocal
            ? [`http://${host}:5021/api/public/settings`, "http://127.0.0.1:5021/api/public/settings", "http://localhost:5021/api/public/settings", "/api/public/settings"]
            : ["/api/public/settings"];
        for (const url of candidates) {
            try {
                const response = await fetch(url, { credentials: "include" });
                if (!response.ok) continue;
                const data = await response.json();
                return data.settings?.themeEngine || {};
            } catch (error) {
                // Try the next local URL.
            }
        }
        return {};
    }

    function exportTheme() {
        const activeTheme = ROOT.dataset.uiTheme || "nothing-os";
        return JSON.stringify({
            version: 1,
            exportedAt: new Date().toISOString(),
            activeTheme,
            presets
        }, null, 2);
    }

    function importTheme(raw) {
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        const theme = safeTheme(parsed.activeTheme || parsed.id);
        return setTheme(theme);
    }

    async function init() {
        setMode(getSavedMode());
        bindModeToggles();
        setTheme(localStorage.getItem(STORAGE_KEY) || "nothing-os", { preview: false });
        const settings = await loadDefaultTheme();
        const allowUserPreference = settings.allowUserPreference !== false;
        const saved = allowUserPreference ? localStorage.getItem(STORAGE_KEY) : "";
        setTheme(saved || settings.activeTheme || settings.defaultTheme || "nothing-os", { preview: false });
    }

    function syncSavedTheme() {
        setMode(getSavedMode(), { persist: false });
        setTheme(localStorage.getItem(STORAGE_KEY) || ROOT.dataset.uiTheme || "nothing-os", { persist: false });
        bindModeToggles();
    }

    ROOT.dataset.theme = getSavedMode();
    ROOT.dataset.uiTheme = safeTheme(localStorage.getItem(STORAGE_KEY) || "nothing-os");

    window.addEventListener("storage", (event) => {
        if ([STORAGE_KEY, MODE_KEY, "theme", "lms_theme"].includes(event.key)) syncSavedTheme();
    });
    window.addEventListener("pageshow", syncSavedTheme);

    window.EngiLearnThemeEngine = {
        presets,
        init,
        apply: (id) => setTheme(id),
        preview: (id) => setTheme(id, { preview: true }),
        export: exportTheme,
        import: importTheme,
        current: () => ROOT.dataset.uiTheme || "nothing-os",
        setMode,
        toggleMode,
        bindModeToggles,
        currentMode: () => document.body.dataset.theme || getSavedMode()
    };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})();
