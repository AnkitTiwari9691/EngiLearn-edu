document.addEventListener("DOMContentLoaded", () => {
    const observer = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) {
                entry.target.classList.add("visible");
            }
        });
    }, {
        threshold: 0.1,
        rootMargin: "0px 0px -50px 0px"
    });

    document.querySelectorAll(".fade-in").forEach((element) => observer.observe(element));

    const hero = document.querySelector("#home");
    const searchForm = document.getElementById("heroSearchForm");
    const searchInput = document.getElementById("heroSearchInput");

    if (hero && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        hero.classList.add("hero-motion-ready");
    }

    searchForm?.addEventListener("submit", (event) => {
        event.preventDefault();
        const query = String(searchInput?.value || "").trim();
        if (!query) {
            searchInput?.focus();
            return;
        }

        const normalized = query.toLowerCase();
        let target = "videos";
        const matchingBranch = [...document.querySelectorAll("#branchesGrid .branch-card")]
            .find((card) => card.textContent.toLowerCase().includes(normalized));
        if (matchingBranch) target = "branches";
        else if (/branch|course|department/.test(normalized)) target = "branches";
        else if (/pyq|paper|repeat|important|quiz|question/.test(normalized)) target = "pyq";
        else if (/tool|compiler|ai/.test(normalized)) target = "ai-tools";

        if (target === "videos") {
            const videoSearch = document.getElementById("videoSearchInput");
            if (videoSearch) {
                videoSearch.value = query;
                videoSearch.dispatchEvent(new Event("input", { bubbles: true }));
            }
        }
        (matchingBranch || document.getElementById(target))?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
});
