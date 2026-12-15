/**
 * The GraphQL queries instagram.com's own web client runs, captured from its traffic.
 *
 * Instagram rotates doc_ids and the `__relay_internal__pv__*` provider flags over time. These are
 * only fallbacks: whenever the page itself runs a query, the browser learns its current doc_id
 * and provider flags and those win (see `learnQuery` in browser.ts). If a tool starts failing
 * with "missing_required_variable_value" or an unknown-document error, open the matching page in
 * a normal browser, find the request by its `x-fb-friendly-name` header and update it here.
 */
export interface QueryDef {
  name: string;
  docId: string;
  variables: Record<string, unknown>;
}

const pv = (flag: string) => `__relay_internal__pv__${flag}relayprovider`;

export const QUERIES = {
  searchUsers: {
    name: "PolarisSearchBoxRefetchableQuery",
    docId: "27706427925724183",
    variables: { hasQuery: true },
  },
  profileById: {
    name: "PolarisProfilePageContentQuery",
    docId: "29442174885450179",
    variables: {
      enable_integrity_filters: true,
      [pv("PolarisCannesGuardianExperienceEnabled")]: true,
      [pv("PolarisCASB976ProfileEnabled")]: false,
      [pv("PolarisProfileInformTreatmentBannerEnabled")]: false,
      [pv("PolarisWebSchoolsEnabled")]: false,
      [pv("PolarisProfileRingsGradientEnabled")]: true,
      [pv("PolarisLegalReportEnabled")]: false,
      [pv("PolarisRepostsConsumptionEnabled")]: true,
      [pv("PolarisShortDramaEnabled")]: true,
    },
  },
  postsFirstPage: {
    name: "PolarisProfilePostsQuery",
    docId: "29726074946988224",
    variables: {
      data: {
        count: 12,
        include_reel_media_seen_timestamp: true,
        include_relationship_info: true,
        latest_besties_reel_media: true,
        latest_reel_media: true,
      },
      [pv("PolarisProductTagIndicatorEnabled")]: true,
      [pv("PolarisLinksInMediaEnabled")]: true,
      [pv("PolarisMultiCaptionCarouselEnabled")]: true,
      [pv("PolarisShortDramaEnabled")]: true,
      [pv("PolarisSEOIsCrawler")]: false,
      [pv("PolarisThreadsStyleCommentsEnabled")]: false,
      [pv("PolarisReelsRecoDebugOverlayEnabled")]: false,
    },
  },
  postsNextPage: {
    name: "PolarisProfilePostsTabContentQuery_connection",
    docId: "30694157606840940",
    variables: {
      before: null,
      data: {
        count: 12,
        include_reel_media_seen_timestamp: true,
        include_relationship_info: true,
        latest_besties_reel_media: true,
        latest_reel_media: true,
      },
      first: 12,
      include_multi_captions: true,
      last: null,
      pass_links_in_media_enabled: true,
      pass_product_tag_indicator_enabled: true,
      [pv("PolarisProductTagIndicatorEnabled")]: true,
      [pv("PolarisLinksInMediaEnabled")]: true,
      [pv("PolarisMultiCaptionCarouselEnabled")]: true,
      [pv("PolarisShortDramaEnabled")]: true,
      [pv("PolarisSEOIsCrawler")]: false,
      [pv("PolarisThreadsStyleCommentsEnabled")]: false,
      [pv("PolarisReelsRecoDebugOverlayEnabled")]: false,
    },
  },
  reelsFirstPage: {
    name: "PolarisProfileReelsTabContentQuery",
    docId: "29460803340213850",
    variables: {
      [pv("PolarisProductTagIndicatorEnabled")]: true,
      [pv("PolarisShortDramaEnabled")]: true,
    },
  },
  reelsNextPage: {
    name: "PolarisProfileReelsTabContentQuery_connection",
    docId: "41670553525877470",
    variables: {
      first: 12,
      showProductTagBadge: true,
      [pv("PolarisProductTagIndicatorEnabled")]: true,
      [pv("PolarisShortDramaEnabled")]: true,
    },
  },
  post: {
    name: "PolarisPostRootQuery",
    docId: "29298464936443274",
    variables: {
      include_longform_landscape_cover: false,
      [pv("PolarisLegalReportEnabled")]: false,
      [pv("PolarisAdDebugToolEnabled")]: false,
      [pv("PolarisShortDramaEnabled")]: true,
      [pv("PolarisProductTagIndicatorEnabled")]: true,
      [pv("PolarisLinksInMediaEnabled")]: true,
      [pv("PolarisThreadsStyleCommentsEnabled")]: false,
      [pv("PolarisMultiCaptionCarouselEnabled")]: true,
    },
  },
  commentsFirstPage: {
    name: "PolarisPostCommentsContainerQuery",
    docId: "28967752479583802",
    variables: {
      [pv("PolarisIsMobileWeb")]: false,
      [pv("PolarisLikedByAuthorBadgeEnabled")]: true,
      [pv("PolarisIsLoggedIn")]: true,
      [pv("PolarisThreadsStyleCommentsEnabled")]: false,
      [pv("PolarisPinnedCommentsEnabled")]: true,
    },
  },
  commentsNextPage: {
    name: "PolarisPostCommentsPaginationQuery",
    docId: "29250323357962155",
    variables: {
      first: 10,
      is_mobile_web: false,
      liked_by_author_badge_enabled: true,
      sort_order: "popular",
      [pv("PolarisIsMobileWeb")]: false,
      [pv("PolarisLikedByAuthorBadgeEnabled")]: true,
      [pv("PolarisIsLoggedIn")]: true,
      [pv("PolarisThreadsStyleCommentsEnabled")]: false,
      [pv("PolarisPinnedCommentsEnabled")]: true,
    },
  },
  likers: {
    name: "PolarisMobileLikedByRootQuery",
    docId: "29594148470198139",
    variables: {},
  },
} satisfies Record<string, QueryDef>;
