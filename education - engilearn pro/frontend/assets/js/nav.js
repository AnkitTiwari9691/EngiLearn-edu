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
        link.addEventListener("click", () => {
            document.body.classList.remove("nav-open");
            toggle.setAttribute("aria-expanded", "false");
            toggle.innerHTML = `<i class="fas fa-bars"></i>`;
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
