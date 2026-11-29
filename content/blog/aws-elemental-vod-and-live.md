---
slug: aws-elemental-vod-and-live
title: "AWS Elemental for VOD and live: how the pipes actually move"
description: "A personal walkthrough of a streaming stack that uses S3, MediaConvert, MediaConnect, MediaLive, MediaPackage, MediaTailor, NLB, and CloudFront for VOD and live delivery."
date: "2026-11-29"
tags: [AWS, MediaConvert, MediaLive, MediaPackage, CloudFront, Streaming]
cover: "/blog/aws-elemental-vod-and-live/vod-pipeline.png"
---

Streaming platforms ship two different video problems through one AWS Elemental family. VOD is a file that must become an ABR HLS package and a catalogue record. Live is a contribution signal that must stay up, fail over across AZs, and leave the edge as HLS or DASH with optional server-side ads.

This post is an explanation of that split from work I have done on in-house stream Terraform and a VOD trigger Lambda. It skips account IDs, webhook URLs, and office IPs.

## The shape of the stack

Think of three layers.

1. **Ingest.** Files land in S3 for VOD. Contribution arrives as SRT on a multi-AZ Network Load Balancer for live.
2. **Transform.** MediaConvert builds VOD ladders. MediaConnect plus MediaLive plus MediaPackage build live ladders.
3. **Edge.** One CloudFront distribution fronts the S3 origin for packaged VOD and the MediaPackage and MediaTailor origins for live.

VOD and live share the edge on purpose. Players keep one hostname family. Ops keep one WAF, one TLS cert path, and one place to watch 4xx and 5xx.

<img src="/blog/aws-elemental-vod-and-live/vod-pipeline.png" alt="VOD pipeline from product warehouse upload through MediaConvert to CloudFront" class="rounded"/>

## VOD: warehouse file to playable product

### What has to be true

A warehouse export is not a product. The platform needs:

- HLS segments under a stable product key
- optional captions beside that key
- a database record the apps can resolve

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

### After segments exist

When MediaConvert finishes, HLS lives under `public/vod/{productId}/`. That prefix is on the same bucket CloudFront uses as its default S3 origin for the stream distribution.

An in-house DB pipeline then publishes or updates the video record so catalogue, EPG, and players can resolve the product. This post does not invent that publisher’s internals. From the platform’s point of view the contract is simple: segments under the product prefix, then metadata that points players at the CloudFront URL for that package.

### VOD failure mode

If convert or caption copy fails, the Lambda sends a Slack failure notice with source and intended destination. Ops can re-drop the file. The trigger is idempotent enough for a re-upload of the same product id because the destination key is derived from that id.

### VOD sequence, short form

1. Warehouse uploads `private/upload/...{productId}....ts`
2. S3 notifies the Lambda
3. MediaConvert writes `public/vod/{productId}/index*`
4. Optional `.srt` lands as `index-TRD.srt`
5. In-house publish updates the video record
6. Clients fetch manifests and segments through CloudFront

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

A long startover window keeps recent live available for catch-up style playback without a separate VOD convert. DRM hooks exist in the module but stay optional in the live config this post describes.

### CloudFront behaviors

The live CloudFront distribution is more than a cache in front of MediaPackage.

- **Default behavior** goes to the S3 origin. That path serves packaged VOD and helper endpoints.
- **Ordered behaviors** map MediaPackage HLS and DASH path prefixes to per-channel MediaPackage origins, with the managed Elemental MediaPackage cache policy.
- **MediaTailor behaviors** disable caching for session init, manifests, and ad-stitched segment paths.

Origin Shield is enabled in `ap-southeast-1` on the MediaPackage and MediaTailor origins.

### MediaTailor SSAI

A MediaTailor config for live linear ad insertion sits in front of the plain HLS and DASH MediaPackage URLs. Configuration aliases carry:

- `channelAdUnit` per channel id
- `videoSource` keys for plain HLS and plain MPD per channel

Players that need SSAI start a MediaTailor session through CloudFront. Players that need the clean linear feed can still hit the MediaPackage behaviors directly.

Separate tooling can push SCTE-35 splice inserts into a MediaLive schedule when the headend needs an explicit ad break.

### Start and stop without a console click

EventBridge Scheduler owns start and stop for MediaConnect flows in both regions and for MediaLive channels in Singapore. Cron expressions use the `Asia/Hong_Kong` timezone. Each channel can carry `start_cron`, `stop_cron`, and an enable flag.

That matters for event channels that should not burn MediaLive hours overnight. The Terraform map lists the channels. Flipping `is_enable_scheduling` is the operational switch for a major event window.

### Observability

Each channel gets SNS topics and CloudWatch alarms on CloudFront 4xx rates for HLS and DASH origin endpoints. Alarm and OK actions fan into email endpoints that land in Slack. The threshold is a few percent over a multi-period window so a brief blip does not page anyone.

## Why this design holds up

### One edge, two ingest models

VOD is object-driven. Live is signal-driven. Forcing both through the same ingest would either make live wait on files or make VOD pretend to be a 24/7 encoder. The shared piece that actually helps is CloudFront plus a clear public prefix for finished media.

### Regions follow the physics

Contribution enters Hong Kong because that is where the contribution network is. Encode and package in Singapore because that is where MediaLive, MediaPackage, MediaTailor, and the S3 origin already sit. MediaConnect is the bridge, not a second media plane.

### ABR choices track the product

VOD and live ladders are close but not identical. Live keeps 50 fps on the top rungs because contribution is interlaced broadcast timing. VOD tops out at a 1080p50-style rung and spends more of the ladder on 25/30 fps phones. Both keep a very small 270p rung for weak networks.

### Ads are signals, not afterthoughts

VOD injects ESAM-driven SCTE-35 during convert. Live carries SCTE-35 through MediaLive and MediaPackage, then MediaTailor can stitch. The marker path is present even when a given title has no ads today.

## How-to: follow a title through the pipes

### Trace a VOD product

1. Confirm the warehouse object key is under `private/upload/` and contains the 15-digit product id.
2. Confirm the object ends with `.ts` or `.srt`.
3. Watch the VOD trigger logs for the MediaConvert `CreateJob` or the SRT copy.
4. List `public/vod/{productId}/` for the HLS index and segments.
5. Confirm the in-house publish path updated the video record.
6. Fetch the CloudFront URL for that product and open the master playlist.

### Trace a live channel

1. Confirm contribution is sending SRT to the NLB listener port for that channel.
2. Confirm MediaConnect flows are started in Hong Kong and Singapore.
3. Confirm the MediaLive channel is running and attached to the Singapore inputs.
4. Open the MediaPackage HLS or DASH endpoint through the CloudFront path pattern for that channel.
5. If SSAI is required, start a MediaTailor session and confirm ad decisioning against the channel ad unit.
6. If the channel should sleep outside a window, confirm EventBridge schedules are enabled and the cron matches `Asia/Hong_Kong`.

## What this is not

This is not a tutorial that stands up the stack from an empty account. The Terraform modules already encode VPC, NLB, MediaConnect, MediaLive, MediaPackage, MediaTailor, CloudFront, IAM, SNS, and Scheduler. The VOD trigger already encodes the MediaConvert job shape.

If you are changing the system, change one contract at a time: upload path, product id regex, ladder, ingest port, or CloudFront path pattern. Those are the seams the code already treats as configuration.

## Closing

The Elemental setup is two pipelines with a shared edge. VOD is S3 event to MediaConvert to public prefix to catalogue. Live is SRT to multi-AZ NLB to MediaConnect to MediaLive to MediaPackage to CloudFront, with MediaTailor when ads must stitch at the edge.

Once you see that split, the Terraform modules read as two ingest contracts that share one CDN.
