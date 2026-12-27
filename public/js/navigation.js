(function () {
    var nav = document.querySelector('.site-nav');
    if (!nav) return;

    var toggle = nav.querySelector('.nav-toggle');
    var links = nav.querySelectorAll('.nav-links a');
    if (!toggle) return;

    function setOpen(open) {
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', open ? 'Close navigation menu' : 'Open navigation menu');
        nav.classList.toggle('is-open', open);
    }

    toggle.addEventListener('click', function () {
        setOpen(toggle.getAttribute('aria-expanded') !== 'true');
    });

    links.forEach(function (link) {
        link.addEventListener('click', function () {
            setOpen(false);
        });
    });

    nav.addEventListener('keydown', function (event) {
        if (event.key === 'Escape' && toggle.getAttribute('aria-expanded') === 'true') {
            setOpen(false);
            toggle.focus();
        }
    });

    window.addEventListener('resize', function () {
        if (window.innerWidth > 768) setOpen(false);
    });
})();

// Keeps the underline on the tab you just tapped
(function () {
    var links = document.querySelectorAll('.nav-links a');
    links.forEach(function (a) {
        a.addEventListener('click', function () {
            links.forEach(function (x) { x.classList.remove('is-active'); });
            a.classList.add('is-active');
        });
    });
})();
