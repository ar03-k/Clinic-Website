(function () {
    var gallery = document.querySelector('.svc-photos');
    if (!gallery || typeof HTMLDialogElement === 'undefined') return;

    var dialog = document.createElement('dialog');
    dialog.className = 'svc-lightbox';
    dialog.setAttribute('aria-label', 'Photo viewer');

    var image = document.createElement('img');
    dialog.appendChild(image);
    document.body.appendChild(dialog);

    function openImage(source) {
        image.src = source.currentSrc || source.src;
        image.alt = source.alt;
        dialog.showModal();
    }

    gallery.querySelectorAll('img').forEach(function (photo) {
        photo.tabIndex = 0;
        photo.setAttribute('role', 'button');
        photo.setAttribute('aria-label', 'View full-size image: ' + photo.alt);
    });

    gallery.addEventListener('click', function (event) {
        var photo = event.target.closest('.svc-photos img');
        if (photo) openImage(photo);
    });

    gallery.addEventListener('keydown', function (event) {
        var photo = event.target.closest('.svc-photos img');
        if (photo && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault();
            openImage(photo);
        }
    });

    dialog.addEventListener('click', function (event) {
        if (event.target === dialog) dialog.close();
    });
})();
