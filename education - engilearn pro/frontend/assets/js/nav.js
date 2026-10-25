function initMobileNavigation() {
    const toggle = document.querySelector(".mobile-menu-toggle");
    const menu = document.querySelector(".nav-menu");
    if (!toggle || !menu) return;

    toggle.addEventListener("click", () => {
        const isOpen = document.body.classList.toggle("nav-open");
        toggle.setAttribute("aria-expanded", String(isOpen));
        toggle.innerHTML = `<i class="fas ${isOpen ? "fa-xmark" : "fa-bars"}"></i>`;
    });

    menu.querySelectorAll("a").forEach((link) => {
        link.addEventListener("click", (event) => {
            document.body.classList.remove("nav-open");
            toggle.setAttribute("aria-expanded", "false");
            toggle.innerHTML = `<i class="fas fa-bars"></i>`;

            let destination;
            try {
                destination = new URL(link.href, window.location.href);
            } catch (error) {
                return;
            }
            if (destination.origin !== window.location.origin
                || destination.pathname !== window.location.pathname
                || destination.search !== window.location.search
                || !destination.hash) return;

            const targetId = decodeURIComponent(destination.hash.slice(1));
            const target = document.getElementById(targetId);
            if (!target) return;

            event.preventDefault();
            if (window.location.hash !== destination.hash) {
                window.history.pushState(null, "", destination.hash);
            }
            target.scrollIntoView({ behavior: "smooth", block: "start" });

            // Long sections can load cards during the scroll and move the target.
            window.setTimeout(() => {
                if (!target.isConnected || window.location.hash !== destination.hash) return;
                const headerBottom = document.querySelector(".header")?.getBoundingClientRect().bottom || 0;
                const offset = target.getBoundingClientRect().top - headerBottom - 12;
                if (Math.abs(offset) > 48) window.scrollBy({ top: offset, behavior: "smooth" });
            }, 900);
        });
    });
}

function protectNavigationFromVignetteAds() {
    const markNavigationLink = (link) => {
        if (!(link instanceof HTMLAnchorElement) || !link.hasAttribute("href")) return;
        if (link.closest(".adsbygoogle, [data-ad], [data-google-ad]")) return;
        let destination;
        try {
            destination = new URL(link.href, window.location.href);
        } catch (error) {
            return;
        }
        if (destination.origin === window.location.origin || link.hasAttribute("download")) {
            link.setAttribute("data-google-vignette", "false");
        }
    };

    document.querySelectorAll("a[href]").forEach(markNavigationLink);
    document.addEventListener("click", (event) => {
        markNavigationLink(event.target?.closest?.("a[href]"));
    }, true);

    const observer = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            if (mutation.type === "attributes") {
                markNavigationLink(mutation.target);
                return;
            }
            mutation.addedNodes.forEach((node) => {
                if (!(node instanceof Element)) return;
                if (node.matches("a[href]")) markNavigationLink(node);
                node.querySelectorAll("a[href]").forEach(markNavigationLink);
            });
        });
    });
    observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["href"]
    });
}

protectNavigationFromVignetteAds();

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initMobileNavigation);
} else {
    initMobileNavigation();
}
