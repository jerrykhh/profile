---
slug: aws-elemental-vod-and-live
title: "AWS Elemental for VOD and live: how the pipes actually move"
description: "How a production streaming service wires S3, MediaConvert, MediaConnect, MediaLive, MediaPackage, NLB, and CloudFront for VOD and live — including DRM, dual HLS/DASH packaging, and the edge URL map."
date: "2026-11-29"
tags: [AWS, MediaConvert, MediaLive, MediaPackage, CloudFront, Streaming, DRM, HLS, DASH]
cover: "/blog/aws-elemental-vod-and-live/vod-pipeline.png"
---

A production streaming service ships two different video problems through one AWS Elemental family. VOD is a file that must become an ABR package, a catalogue record, and (when rights require it) a DRM-protected asset that still plays on every target device. Live is a contribution signal that must stay up, fail over across AZs, and leave the edge as HLS or DASH with the same DRM contract.

This post explains that split as it runs in production: in-house stream Terraform, a VOD trigger Lambda, packaging choices for iOS versus everything else, the DRM key lifecycle that outlives a single encode job, and the CloudFront URL shapes players actually open. It skips account IDs, webhook URLs, SPEKE secrets, and office IPs. Server-side ads sit in [Think more](#think-more-mediatailor-ssai) — useful, but not required to understand the pipes.

## The shape of the stack

Think of three layers.

1. **Ingest.** Files land in S3 for VOD. Contribution arrives as SRT on a multi-AZ Network Load Balancer for live.
2. **Transform.** MediaConvert builds VOD ladders (and optional encryption). MediaConnect plus MediaLive plus MediaPackage build live ladders and endpoints.
3. **Edge.** One CloudFront distribution fronts the S3 origin for packaged VOD and the MediaPackage origins for live.

VOD and live share the edge on purpose. Players keep one hostname family. Ops keep one WAF, one TLS cert path, and one place to watch 4xx and 5xx.

In this write-up that hostname looks like `inhouse-streaming.abc.com` — a stand-in for the real distribution alias.

<img src="/blog/aws-elemental-vod-and-live/vod-pipeline.png" alt="VOD pipeline from product warehouse upload through MediaConvert to CloudFront" class="rounded"/>

<img src="/blog/aws-elemental-vod-and-live/edge-endpoints.png" alt="CloudFront edge map for VOD HLS DASH and live HLS DASH under inhouse-streaming.abc.com" class="rounded"/>

## VOD: warehouse file to playable product

### What has to be true

A warehouse export is not a product. The platform needs:

- ABR segments under a stable product key (HLS today; DASH when non-Apple clients need it)
- optional captions beside that key
- a database record the apps can resolve
- when rights demand it, encryption that a license server can still unlock years later

MediaConvert does the packaging. An S3 event starts the work. A later in-house publish path updates the video record once segments exist.

### Path and event contract

Uploads must land under `private/upload/`. The object key must contain a 15-digit product id. The Lambda ignores anything else.

Two object types matter:

- `.ts` mezzanine video starts a MediaConvert job
- `.srt` captions copy to the public product prefix

Everything else is a no-op.

### What the trigger does

The VOD trigger is a small Lambda. On a matching `.ts` object it:

1. Reads object size with `HeadObject`
2. Builds a MediaConvert `CreateJob` request
3. Sets input to `s3://{bucket}/{key}`
4. Sets HLS destination to `s3://{bucket}/public/vod/{productId}/index`
5. Posts a Slack ops notice with source, destination, and size

On a matching `.srt` object it copies the file to:

`public/vod/{productId}/index-TRD.srt`

Caption handling does not wait for the convert job. Warehouse can drop video and captions on different clocks.

### MediaConvert ladder and packaging

The job writes an Apple HLS group with segmented files. Segment length is 6 seconds. Rate control is QVBR. Ad markers use the Elemental style, and an ESAM signal-processing payload injects SCTE-35 points at configured NPT times so VOD can carry mid-roll opportunities the same way live can.

The named outputs are:

| Name modifier | Resolution | Max bitrate |
| --- | --- | --- |
| `_1080p6000k50fps` | 1920×1080 | 6 Mbps |
| `_720p2400k25fps` | 1280×720 | 2.4 Mbps |
| `_360p960k25fps` | 640×360 | 0.96 Mbps |
| `_270p360k25fps` | 480×270 | 0.36 Mbps |

Audio is AAC stereo on each rendition. Acceleration stays off. The queue and IAM role sit in `ap-southeast-1`.

That HLS-only job is the baseline path. Dual HLS and DASH packaging, and when to add it, is covered in [HLS and DASH](#hls-and-dash-one-title-two-packages).

### After segments exist

When MediaConvert finishes, HLS lives under `public/vod/{productId}/`. That prefix is on the same bucket CloudFront uses as its default S3 origin for the stream distribution.

An in-house DB pipeline then publishes or updates the video record so catalogue, EPG, and players can resolve the product. This post does not invent that publisher’s internals. From the platform’s point of view the contract is simple: segments under the product prefix, then metadata that points players at the CloudFront URL for that package.

Example catalogue URLs once dual packaging is on:

```text
https://inhouse-streaming.abc.com/vod/123456789012345/hls/index.m3u8
https://inhouse-streaming.abc.com/vod/123456789012345/dash/manifest.mpd
```

<img src="/blog/aws-elemental-vod-and-live/vod-urls.png" alt="VOD path from warehouse upload through MediaConvert to HLS and DASH CloudFront URLs" class="rounded"/>

### VOD failure mode

If convert or caption copy fails, the Lambda sends a Slack failure notice with source and intended destination. Ops can re-drop the file. The trigger is idempotent enough for a re-upload of the same product id because the destination key is derived from that id.

### VOD sequence, short form

1. Warehouse uploads `private/upload/...{productId}....ts`
2. S3 notifies the Lambda
3. MediaConvert writes `public/vod/{productId}/index*`
4. Optional `.srt` lands as `index-TRD.srt`
5. In-house publish updates the video record with the CloudFront package URLs
6. Clients fetch manifests and segments through `inhouse-streaming.abc.com`

## Live: contribution signal to adaptive stream

Live has no “upload finished” moment. The pipe must stay warm, absorb AZ loss, and keep manifests updating.

<img src="/blog/aws-elemental-vod-and-live/live-pipeline.png" alt="Live pipeline from SRT contribution through NLB, MediaConnect, MediaLive, MediaPackage, and CloudFront" class="rounded"/>

### Contribution and multi-AZ ingest

Contribution arrives as SRT. In Hong Kong (`ap-east-1`) a public Network Load Balancer spans two AZs with Elastic IPs. Each live channel gets its own UDP listener port and target group.

Targets are MediaConnect VPC-source ingest addresses. Each channel creates one MediaConnect flow per public subnet, so ingest exists in both AZs. Protocol is `srt-listener`. Bitrate and latency caps come from the Elemental module defaults.

Security groups allow UDP only on the ingest port range from known contribution sources. The NLB does not terminate SRT. It forwards packets to the MediaConnect ENIs.

### Cross-region handoff

Hong Kong is the contribution region. Encoding and packaging run in Singapore (`ap-southeast-1`).

Each channel also creates MediaConnect standard-source flows in Singapore. Those flows pull from the Hong Kong flows. MediaLive inputs attach to the Singapore flow ARNs.

That split keeps contribution close to the source network and keeps MediaLive and MediaPackage in the region where the rest of the delivery stack already runs.

<img src="/blog/aws-elemental-vod-and-live/regions-handoff.png" alt="Cross-region live handoff from Hong Kong contribution through Singapore MediaLive and MediaPackage to CloudFront" class="rounded"/>

### MediaLive encode

MediaLive channels use class `STANDARD` with pipeline locking. Input is treated as HD AVC. Global timing uses the system clock.

Video ladder for live:

| Output | Size | Frame rate | Target bitrate family |
| --- | --- | --- | --- |
| `1080p50` | 1920×1080 | 50 fps | ~5 Mbps QVBR, max 6 Mbps |
| `720p50` | 1280×720 | 50 fps | ~2 Mbps QVBR, max 2.4 Mbps |
| `360p25` | 640×360 | 25 fps | ~0.8 Mbps QVBR |
| `270p25` | 480×270 | 25 fps | ~0.3 Mbps QVBR |

Audio tracks follow MPEG-TS PIDs configured per channel. Each PID becomes an AAC audio-only output as well as an audio description on the video outputs. Optional DVB-sub captions burn in when a caption PID is set.

Destination is MediaPackage, not a direct HLS push to S3.

### MediaPackage and playback formats

MediaPackage exposes HLS and DASH endpoints per channel. Segment duration is 2 seconds. HLS uses SCTE-35 enhanced ad markers and audio rendition groups. DASH uses a full manifest layout with a short update period.

A long startover window keeps recent live available for catch-up style playback without a separate VOD convert. DRM is optional on a given channel but wired through the same MediaPackage SPEKE path described in [DRM](#drm-protecting-what-you-already-packaged).

Through CloudFront those endpoints look like:

```text
https://inhouse-streaming.abc.com/live/ch01/index.m3u8
https://inhouse-streaming.abc.com/live/ch01/manifest.mpd
```

Path prefixes are configuration. The important part is one hostname, one channel id, two package shapes.

### CloudFront behaviors

The live CloudFront distribution is more than a cache in front of MediaPackage.

- **Default behavior** goes to the S3 origin. That path serves packaged VOD (`/vod/*`) and helper endpoints.
- **Ordered behaviors** map MediaPackage HLS and DASH path prefixes (`/live/*/index.m3u8`, `/live/*/manifest.mpd`, and their segment trees) to per-channel MediaPackage origins, with the managed Elemental MediaPackage cache policy.

Origin Shield is enabled in `ap-southeast-1` on the MediaPackage origins.

### Start and stop without a console click

EventBridge Scheduler owns start and stop for MediaConnect flows in both regions and for MediaLive channels in Singapore. Cron expressions use the `Asia/Hong_Kong` timezone. Each channel can carry `start_cron`, `stop_cron`, and an enable flag.

That matters for event channels that should not burn MediaLive hours overnight. The Terraform map lists the channels. Flipping `is_enable_scheduling` is the operational switch for a major event window.

### Observability

Each channel gets SNS topics and CloudWatch alarms on CloudFront 4xx rates for HLS and DASH origin endpoints. Alarm and OK actions fan into email endpoints that land in Slack. The threshold is a few percent over a multi-period window so a brief blip does not page anyone.

## HLS and DASH: one title, two packages

Apple devices and Safari expect HLS. Most other phones, browsers, and connected TVs are happier with DASH, especially once Widevine or PlayReady enters the picture. A production catalogue cannot pretend one packaging format covers every client.

<img src="/blog/aws-elemental-vod-and-live/packaging-hls-dash.png" alt="Dual HLS and DASH packaging from one encode into CloudFront with platform-specific client selection" class="rounded"/>

### What each format is for

| Client family | Preferred package | Typical DRM | Example edge URL |
| --- | --- | --- | --- |
| iOS, iPadOS, tvOS, Safari | HLS | FairPlay Streaming | `…/vod/{id}/hls/index.m3u8` |
| Android, Chrome, many CTVs | DASH | Widevine | `…/vod/{id}/dash/manifest.mpd` |
| Xbox / Windows / some CTVs | DASH (or Smooth) | PlayReady | `…/vod/{id}/dash/manifest.mpd` |

HLS alone is enough for an Apple-first surface. The moment Android apps, smart TVs, or browser players become first-class, the service needs a DASH path with matching ABR rungs and the same catalogue product id.

Live already solves this at MediaPackage: one MediaLive encode feeds both HLS and DASH endpoints. VOD is where the gap shows up if MediaConvert only writes an HLS group.

### How to serve both

Three patterns show up in Elemental stacks. Pick one contract and keep the catalogue honest about it.

1. **Dual MediaConvert output groups.** One job writes HLS under `public/vod/{productId}/hls/` and DASH (or CMAF + DASH manifest) under `public/vod/{productId}/dash/`. Same ladder shape, two packages, two CloudFront URLs on the video record.
2. **CMAF shared segments with dual manifests.** MediaConvert or MediaPackage VOD emits CMAF fragments once, then HLS and DASH playlists reference the same media. Fewer bytes on disk; encryption and playlist settings still have to satisfy both FairPlay and Widevine/PlayReady.
3. **Live-style packager for VOD.** Push or harvest packaged VOD into MediaPackage (or MediaPackage VOD) so HLS and DASH endpoints share the same operational model as live.

Client selection stays in the app or player SDK: resolve the product, read the platform, request the matching URL. Do not ask CloudFront to sniff User-Agent and rewrite packages. That hides failures and makes A/B debugging painful.

### What breaks if you skip dual packaging

An HLS-only VOD library forces non-Apple clients onto less reliable HLS implementations, or forces a second full re-encode later. Dual packaging at ingest costs more MediaConvert minutes up front and avoids a catalogue migration when Android traffic becomes real.

## DRM: protecting what you already packaged

Clear segments on a public CloudFront prefix are fine for free or lightly protected titles. Licensed catalogue, premium windows, and studio deals need encryption at package time and a license path at play time.

<img src="/blog/aws-elemental-vod-and-live/drm-speke.png" alt="SPEKE key exchange between MediaConvert or MediaPackage, a key provider, and a player requesting Widevine FairPlay or PlayReady licenses" class="rounded"/>

### Why DRM is needed

Without DRM, anyone who can fetch a manifest can keep the segments. Rights holders treat that as redistribution risk. DRM also gives the service revocation, device limits, and offline rules that a signed URL alone cannot express. The encode pipeline encrypts; the license server decides whether *this* session may decrypt.

### How Elemental talks to DRM systems

AWS Elemental does not run Widevine, FairPlay, or PlayReady itself. It speaks **SPEKE** (Secure Packager and Encoder Key Exchange) to a key provider you operate or buy.

- **MediaConvert** requests keys over SPEKE when a VOD job enables encryption, then writes encrypted HLS/DASH (or CMAF) plus the signaling each DRM system needs in the playlist or PSSH boxes.
- **MediaPackage** does the same for live (and for VOD endpoints when that path is used): SPEKE at package time, encrypted endpoints on the edge.
- A single SPEKE (often v2) endpoint can return **multi-DRM** material so one package set carries **Widevine**, **FairPlay**, and **PlayReady** key material under distinct key IDs where required.

Operationally the stack needs:

- a SPEKE HTTPS endpoint the encoder/packager can reach
- IAM and network rules that only MediaConvert/MediaPackage may call it
- player SDKs that request licenses from the same DRM vendor (or your license proxy) using the key IDs embedded in the package
- catalogue fields for DRM mode, key system hints, and license endpoint selection per platform

The player still opens the same edge URLs. DRM changes what happens after the manifest loads, not the hostname shape.

### Contingency: keys stop working for older VOD

Encrypted VOD is a long-lived object graph. Segments on S3 keep referring to the key IDs written at package time. Years later, playback fails when the license path can no longer mint a key for those IDs.

Common causes:

- the DRM vendor rotates or retires key material
- a SPEKE/provider migration changes key ID namespaces
- license policies or contracts expire for a window of titles
- you delete or lose the key archive that maps content id → key id

What that means in production:

- **Manifests still 200.** `https://inhouse-streaming.abc.com/vod/…/index.m3u8` looks healthy. Players fail at license acquisition or decrypt.
- **New encodes may work while the catalogue library does not.** Only titles packaged against the current key space play.
- **Re-uploading the mezzanine is the recovery path** unless you can restore the old keys. Ops re-run MediaConvert with the live SPEKE config, write a new package prefix (or overwrite with a versioned layout), update catalogue URLs and DRM metadata, then invalidate or wait out CloudFront TTLs.

How to reduce blast radius before it happens:

1. Treat key IDs as durable catalogue data. Persist content id, key ids, DRM system, SPEKE provider, and package path.
2. Prefer provider contracts that keep historical keys available for the life of the library, not only for new encodes.
3. Version package prefixes (`…/v1/`, `…/v2/`) so a re-encrypt does not fight CDN caches of the old encrypted segments.
4. Keep mezzanine (or a recoverable intermediate) long enough to re-package the whole DRM library if the vendor relationship ends.
5. Smoke-test license acquisition on a sample of *old* product ids after every SPEKE or DRM vendor change — not only on a freshly encoded title.

Live is kinder here: MediaPackage re-packages continuously, so a SPEKE cutover mostly affects the live edge going forward. VOD is where DRM debt accumulates on disk.

## Why this design holds up

### One edge, two ingest models

VOD is object-driven. Live is signal-driven. Forcing both through the same ingest would either make live wait on files or make VOD pretend to be a 24/7 encoder. The shared piece that actually helps is CloudFront plus a clear public prefix for finished media — one hostname such as `inhouse-streaming.abc.com` for both product types.

### Regions follow the physics

Contribution enters Hong Kong because that is where the contribution network is. Encode and package in Singapore because that is where MediaLive, MediaPackage, and the S3 origin already sit. MediaConnect is the bridge, not a second media plane.

### ABR choices track the product

VOD and live ladders are close but not identical. Live keeps 50 fps on the top rungs because contribution is interlaced broadcast timing. VOD tops out at a 1080p50-style rung and spends more of the ladder on 25/30 fps phones. Both keep a very small 270p rung for weak networks.

### Packaging and DRM are catalogue contracts

HLS versus DASH is a client-routing problem. DRM is a key-lifecycle problem. Both belong in the video record next to the CloudFront URLs, not only in a Terraform module that ops forget after launch.

## How-to: follow a title through the pipes

### Trace a VOD product

1. Confirm the warehouse object key is under `private/upload/` and contains the 15-digit product id.
2. Confirm the object ends with `.ts` or `.srt`.
3. Watch the VOD trigger logs for the MediaConvert `CreateJob` or the SRT copy.
4. List `public/vod/{productId}/` for the HLS index and segments (and the DASH prefix if dual packaging is on).
5. Confirm the in-house publish path updated the video record, including package URLs and DRM fields when encryption is enabled.
6. Fetch `https://inhouse-streaming.abc.com/vod/{productId}/hls/index.m3u8` (and the DASH `manifest.mpd` if present). If DRM is on, confirm a license request succeeds for an *existing* title, not only a newly packed one.

### Trace a live channel

1. Confirm contribution is sending SRT to the NLB listener port for that channel.
2. Confirm MediaConnect flows are started in Hong Kong and Singapore.
3. Confirm the MediaLive channel is running and attached to the Singapore inputs.
4. Open `https://inhouse-streaming.abc.com/live/{channelId}/index.m3u8` or `…/manifest.mpd`.
5. If DRM is enabled, confirm SPEKE responses and a player license for both HLS (FairPlay) and DASH (Widevine/PlayReady) clients as required.
6. If the channel should sleep outside a window, confirm EventBridge schedules are enabled and the cron matches `Asia/Hong_Kong`.

## Think more: MediaTailor SSAI

The core delivery path above ends at clean MediaPackage (or S3) manifests on CloudFront. Server-side ad insertion is an optional layer in front of those manifests, not a requirement to ship VOD or linear live.

When SSAI is needed, MediaTailor sits in front of the plain HLS and DASH MediaPackage URLs. Configuration aliases typically carry a `channelAdUnit` per channel and `videoSource` keys for plain HLS and plain MPD. Players that need ads start a MediaTailor session through additional CloudFront behaviors (session init, personalized manifests, ad-stitched segments — usually uncached). Players that need the clean linear feed keep hitting the MediaPackage behaviors directly.

SCTE-35 still matters either way: VOD can inject ESAM-driven markers at convert time; live can carry markers through MediaLive and MediaPackage, and separate tooling can push splice inserts into a MediaLive schedule when the headend needs an explicit break. MediaTailor is what turns those markers into stitched creatives when the product asks for it.

## What this is not

This is not a tutorial that stands up the stack from an empty account. The Terraform modules already encode VPC, NLB, MediaConnect, MediaLive, MediaPackage, CloudFront, IAM, SNS, and Scheduler. The VOD trigger already encodes the MediaConvert job shape. DRM and dual packaging are production contracts on top of that wiring.

If you are changing the system, change one contract at a time: upload path, product id regex, ladder, ingest port, CloudFront path pattern, package format set, or SPEKE provider. Those are the seams the code already treats as configuration.

## Closing

The Elemental setup is two pipelines with a shared edge. VOD is S3 event to MediaConvert to public prefix to catalogue. Live is SRT to multi-AZ NLB to MediaConnect to MediaLive to MediaPackage to CloudFront. Players open one hostname family — for example `inhouse-streaming.abc.com` with `/vod/…/index.m3u8`, `/vod/…/manifest.mpd`, `/live/…/index.m3u8`, and `/live/…/manifest.mpd`. HLS and DASH cover the device split. SPEKE-backed multi-DRM covers the rights split — and forces you to plan for key survival on already-packaged VOD.

Once you see those contracts, the Terraform modules read as two ingest paths that share one CDN and one set of packaging rules.
