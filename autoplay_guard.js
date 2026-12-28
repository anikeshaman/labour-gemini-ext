(() => {
    'use strict';

    if (window.__DENSE_AI_AUTOPLAY_GUARD__) return;
    window.__DENSE_AI_AUTOPLAY_GUARD__ = true;

    const isAutoplayError = (err) => {
        if (!err) return false;
        const name = String(err.name || '');
        const msg = String(err.message || err || '');
        return (
            name === 'NotAllowedError' ||
            /didn't interact with the document first/i.test(msg) ||
            /play\(\) failed because the user/i.test(msg)
        );
    };

    const origPlay = HTMLMediaElement.prototype.play;
    if (typeof origPlay === 'function') {
        HTMLMediaElement.prototype.play = function (...args) {
            try {
                const res = origPlay.apply(this, args);
                if (res && typeof res.catch === 'function') {
                    return res.catch((err) => {
                        if (isAutoplayError(err) || err?.name === 'AbortError') {
                            return undefined;
                        }
                        throw err;
                    });
                }
                return res;
            } catch (err) {
                if (isAutoplayError(err) || err?.name === 'AbortError') {
                    return Promise.resolve();
                }
                throw err;
            }
        };
    }

    window.addEventListener(
        'unhandledrejection',
        (e) => {
            if (isAutoplayError(e.reason)) {
                e.preventDefault();
                e.stopImmediatePropagation();
            }
        },
        true
    );
})();
