// When browsing images in the FancyBox lightbox, its gallery group is built once, from
// whatever elements match its `selector` in the DOM at the moment it opens. On an
// infinite-scroll album page that is only the first batch of thumbnails (images_per_page),
// so by default fancybox wraps back to image 1 once that batch is exhausted, even though
// more images exist.
//
// The album page itself must keep showing only that first batch until the visitor explicitly
// clicks "view more" there - that part of infinite-scroll already works as intended and must
// not change. So further pages are fetched independently, in the background, and their image
// links are appended into a hidden buffer placed right after the album's own thumbnail grid -
// never into the grid itself, so the visible thumbnail count never changes. Only once there
// really is no next page left do we loop back to image 1.
//
// `loop` must stay true: fancybox disables the actual "next" button
// (`$nextButton.prop("disabled", !loop && index >= group.length - 1)`, see
// jquery.fancybox.js, updateControls()) whenever loop is false and you're on the last loaded
// slide - so with loop:false, clicking "next" on the truly-last image does nothing at all,
// rather than looping back to image 1 (confirmed live). Losing that button is worse than the
// problem loop:false was meant to solve.
//
// With loop:true, fancybox's own jumpTo() eagerly pre-caches the adjacent slide the moment you
// land on *any* slide, keyed by `pos % group.length` using whatever group.length is *at that
// instant* - with no way to invalidate that cache entry later, even after the group has grown.
// Our next() override below intercepts one slide *before* the last loaded one (not the last
// one itself) so the group has already grown by the time fancybox's own jumpTo ever lands
// there, avoiding that pre-cache computing a wrapped position prematurely.
//
// Landing on the true last slide and wrapping back to image 1 is the one transition we never
// let fancybox's own next()/jumpTo(currPos+1) perform, even once genuinely confirmed there's
// nothing left to fetch - calling fancybox's own next() for *that* specific step (going one
// past the end, requiring its internal modulo-wrap arithmetic) was observed live to
// occasionally corrupt its slide bookkeeping (a spurious double afterShow, then stale slides
// ballooning the group with duplicates) when the user kept clicking at that exact boundary
// before fancybox's own fade transition had settled. We instead call `self.jumpTo(0, ...)`
// ourselves - an absolute, already in-range target that needs no modulo/wrap computation at
// all - and keep that click swallowed (instance._zpBPending stays true) until our own afterShow
// hook confirms the new slide actually landed, so a rapid second click at the same boundary
// can't re-enter mid-transition.
//
// Fetching into the hidden buffer also happens eagerly, as soon as the album page loads,
// before any lightbox is opened, so that opening directly on the last currently-loaded
// thumbnail (skipping the others) already has the next page's links in place, and fancybox's
// own initial jumpTo (during its own init(), before any of our code runs) never sees a
// too-small group to begin with.
var zpBSelector;

function zpBGetBuffer( $container ) {
	var $buffer = $container.data('zpBBuffer');
	if (!$buffer) {
		$buffer = $('<div class="zpB-infinite-buffer" aria-hidden="true" style="display:none;"></div>');
		$container.after($buffer);
		$container.data('zpBBuffer', $buffer);
	}
	return $buffer;
}

function zpBGetFetchState( $container ) {
	var state = $container.data('zpBFetchState');
	if (!state) {
		var $pagination = $container.siblings('.infinite-pagination');
		if (!$pagination.length) {
			$pagination = $('.infinite-pagination');
		}
		state = {
			nextUrl: $pagination.find('.infinite-next-page').attr('href') || null,
			loading: false,
			waiters: []
		};
		$container.data('zpBFetchState', state);
	}
	return state;
}

// Fetches state.nextUrl (if any) and appends its image links into the hidden buffer right
// after $container, then advances state.nextUrl from the fetched page's own "next page" link.
// callback is invoked with no arguments once this has happened (or once there was nothing to
// fetch, or the fetch failed) - callers are expected to re-check the live DOM afterwards
// rather than be handed the fetched links directly, since by then they may already be exactly
// what some other, concurrent caller also appended.
function zpBFetchNextIntoBuffer( $container, callback ) {
	var state = zpBGetFetchState($container);

	if (!state.nextUrl) {
		callback();
		return;
	}

	state.waiters.push(callback);

	if (state.loading) {
		return;
	}
	state.loading = true;

	$.get(state.nextUrl).done( function( html ) {
		var $fragment = $('<div>').html(html);
		var $newLinks = $fragment.find('.image-thumb [data-fancybox="images"]');

		state.loading = false;

		if ($newLinks.length) {
			zpBGetBuffer($container).append($newLinks);
			state.nextUrl = $fragment.find('.infinite-next-page').attr('href') || null;
		} else {
			// Unexpected (a page with no thumbs at all) - stop the chain rather than
			// refetching the same empty page forever.
			state.nextUrl = null;
		}

		var waiters = state.waiters;
		state.waiters = [];
		waiters.forEach( function( fn ) { fn(); });
	}).fail( function() {
		// Network hiccup: leave state.nextUrl as-is so a later attempt can retry,
		// but don't leave these callers stuck waiting forever.
		state.loading = false;

		var waiters = state.waiters;
		state.waiters = [];
		waiters.forEach( function( fn ) { fn(); });
	});
}

function zpBGetGalleryContainer( slide ) {
	var $orig = slide && slide.opts && slide.opts.$orig;
	return $orig ? $($orig).closest('.image-wrap') : $();
}

// Adds to `instance` whatever currently-matching elements it doesn't have yet - from the
// hidden buffer, from an earlier addContent() call, or both. Since content is only ever
// appended (to the buffer, and within an open instance's own group), never reordered or
// removed, group.length is a safe "how many have I already got" cursor: slicing the live,
// selector-matched set from there always yields exactly what's new, regardless of whether
// it arrived via the eager background fetch or a previous sync.
function zpBSyncGroup( instance ) {
	var $live = $(zpBSelector);
	if ($live.length > instance.group.length) {
		instance.addContent($live.slice(instance.group.length).toArray());
	}
}

// The gallery's container is resolved once, right when the lightbox opens, from the
// original (live, DOM-attached) thumbnail it was opened from - instance.group[0], which at
// onInit time is always one of the thumbnails fancybox's own `selector` matched on the live
// page.
function zpBPatchInfiniteNext( instance ) {
	var originalNext = instance.next;
	var $container = zpBGetGalleryContainer(instance.group[0]);

	instance._zpBContainer = $container;

	instance.next = function( duration ) {
		var self = this;
		// Intercept one slide *before* the last loaded one - see the file header comment
		// for why.
		var atEnd = self.currIndex >= self.group.length - 2;

		if (!atEnd || !$container.length) {
			return originalNext.call(self, duration);
		}

		// The hidden buffer may already have grown (via the eager background fetch, or an
		// earlier prefetch) since this instance opened - pick that up for free before
		// deciding a real fetch is even needed.
		zpBSyncGroup(self);
		atEnd = self.currIndex >= self.group.length - 2;
		if (!atEnd) {
			return originalNext.call(self, duration);
		}

		// Only one real "next" may be waiting at a time - held until our own afterShow
		// hook confirms the resulting transition actually landed, not just until the fetch
		// settles, so a rapid second click at the exact same boundary can't re-enter while
		// the previous one is still animating.
		if (instance._zpBPending) {
			return false;
		}
		instance._zpBPending = true;

		zpBFetchNextIntoBuffer($container, function() {
			zpBSyncGroup(self);
			if (self.currIndex >= self.group.length - 1) {
				// Nothing came back and nothing more is buffered either: this really is
				// the last image. Jump to the first one ourselves, directly - see the
				// file header comment for why this must not go through fancybox's own
				// next()/jumpTo(currPos+1).
				self.jumpTo(0, duration);
			} else {
				originalNext.call(self, duration);
			}
		});

		// Swallow this "next" until the fetch above settles (synchronously if the
		// page was already cached by a prior prefetch, async otherwise).
		return false;
	};
}

// inc_header.php sets $.fancybox.defaults.onInit/afterShow itself (the "cohabitation
// between keyboard Navigation and Fancybox" flag). Our own onInit/afterShow below would
// otherwise silently replace those for every opened instance, since fancybox only keeps
// one callback per hook. Call whatever was already registered there first, so both run.
function zpBCallDefaultHook( name, instance, extraArgs ) {
	var fn = $.fancybox.defaults[name];
	if ($.isFunction(fn)) {
		fn.apply(instance, [instance].concat(extraArgs || []));
	}
}

// Opportunistic prefetch: start fetching the next page as soon as the second-to-last loaded
// image is shown, so it is often already cached by the time "next" is clicked, and sync it
// into the open gallery right away rather than waiting for that click.
function zpBPrefetchNextPage( instance, current ) {
	var $container = instance._zpBContainer;
	if (!$container || !$container.length) {
		return;
	}

	var atEnd = current.index >= instance.group.length - 2;
	if (!atEnd) {
		return;
	}

	zpBFetchNextIntoBuffer($container, function() {
		zpBSyncGroup(instance);
	});
}

$(document).ready( function() {
	zpBSelector = $("#isotope-wrap").length ? '.isotope-item:visible > [data-fancybox="images"]' : '[data-fancybox="images"]';

	// Kick off the background fetch chain immediately, independent of whether/when any
	// lightbox is opened - purely a head start, see the file header comment.
	$('.image-wrap').each( function() {
		var $container = $(this);
		if ($container.siblings('.infinite-pagination').length) {
			zpBFetchNextIntoBuffer($container, function() {});
		}
	});

	$().fancybox({
		// FancyBox shows only filtered items with Isotope
		selector : zpBSelector,
		loop : true,
		preventCaptionOverlap: false,
		margin : [20, 0],
		buttons : [
			'thumbs',
			'slideShow',
			'close'
		],
		protect : true,
		animationEffect : 'fade',
		touch : {
			vertical : false
		},
		slideShow : {
			autoStart : false,
			speed : 3000
		},

		onInit : function( instance ) {
			zpBCallDefaultHook( 'onInit', instance );
			zpBPatchInfiniteNext( instance );
		},
		afterShow : function( instance, current ) {
			// Clearing the pending flag only here, rather than as soon as the fetch
			// settles, means the swallow in next() above lasts until the resulting
			// transition has actually landed - see the file header comment for why.
			instance._zpBPending = false;
			zpBCallDefaultHook( 'afterShow', instance, [current] );
			zpBPrefetchNextPage( instance, current );
		},

		clickContent : function( current, event ) {
			return current.type === 'image' ? 'toggleControls' : false;
		},
		dblclickContent : function( current, event ) {
			return current.type === 'image' ? 'zoom' : false;
		},
		clickSlide : false,
		clickOutside : false,

		caption : function( instance, item ) {
			if ($(this).find('.caption').length) {
				return $(this).find('.caption').html();
			} else {
				return $(this).attr('title');
			}
		},

		mobile : {
			thumbs : false,
			idleTime : 3,

			clickContent : function( current, event ) {
				return current.type === 'image' ? 'toggleControls' : false;
			},
			dblclickContent : function( current, event ) {
				return current.type === 'image' ? 'next' : false;
			},
			dblclickSlide : false,
		},
	});
});
