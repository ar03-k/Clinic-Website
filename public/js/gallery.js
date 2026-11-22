// Clinic gallery: "See more" toggle + image viewer
(function () {
    var grid = document.getElementById('galleryGrid');
    if (!grid) return;

    var items = Array.prototype.slice.call(grid.querySelectorAll('.gallery-item'));
    var extras = items.filter(function (el) { return el.hasAttribute('data-extra'); });
    var moreBtn = document.getElementById('galleryMore');
    var label = moreBtn.querySelector('.label');

    function setExpanded(open) {
        extras.forEach(function (el) {
            el.hidden = !open;
            el.classList.toggle('is-new', open);
        });
        moreBtn.setAttribute('aria-expanded', String(open));
        label.textContent = open ? 'Show fewer photos' : 'See more photos (' + extras.length + ')';
    }

    moreBtn.addEventListener('click', function () {
        var open = moreBtn.getAttribute('aria-expanded') !== 'true';
        setExpanded(open);
        if (!open) grid.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });

    if (!extras.length) moreBtn.parentNode.hidden = true;
    else setExpanded(false);

    if (typeof HTMLDialogElement === 'undefined') return;

    var box = document.createElement('dialog');
    box.className = 'gallery-lightbox';
    box.setAttribute('aria-label', 'Photo viewer');

    var image = document.createElement('img');
    box.appendChild(image);
    document.body.appendChild(box);

    grid.addEventListener('click', function (e) {
        var btn = e.target.closest('.gallery-item');
        if (!btn) return;
        var source = btn.querySelector('img');
        image.src = source.currentSrc || source.src;
        image.alt = source.alt;
        box.showModal();
    });

    box.addEventListener('click', function (e) {
        if (e.target === box) box.close();
    });
})();
