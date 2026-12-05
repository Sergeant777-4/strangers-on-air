// Apply the saved theme before the page paints (kept in its own file so the security policy can block inline scripts).
(function () { try { var t = JSON.parse(localStorage.getItem('soa-theme')); if (!t) t = 'light'; document.documentElement.dataset.theme = t; } catch (e) {} })();
