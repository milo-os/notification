---
status: provisional
stage: alpha
latest-milestone: "v0"
---

<!-- omit from toc -->
# Notification Hub

- [Summary](#summary)
- [Motivation](#motivation)
  - [Goals](#goals)
  - [Non-Goals](#non-goals)
- [Relationship to the Existing Notification API](#relationship-to-the-existing-notification-api)
- [Proposal](#proposal)
  - [How It Works](#how-it-works)
  - [Why not NATS, Vector, or a gateway](#why-not-nats-vector-or-a-gateway)
  - [User Stories](#user-stories)
  - [Key Capabilities](#key-capabilities)
  - [Notes / Constraints / Caveats](#notes--constraints--caveats)
  - [Risks and Mitigations](#risks-and-mitigations)
- [Design Details](#design-details)
  - [Resource Overview](#resource-overview)
  - [Tenancy and Parent Contexts](#tenancy-and-parent-contexts)
  - [NotificationContact Resource](#notificationcontact-resource)
  - [Notification Resource](#notification-resource)
  - [NotificationTemplate Resource](#notificationtemplate-resource)
  - [Contact Resolution and Hierarchy](#contact-resolution-and-hierarchy)
  - [Category-Based Routing and Preference Enforcement](#category-based-routing-and-preference-enforcement)
  - [NotificationProviderClass Resource](#notificationproviderclass-resource)
  - [NotificationDelivery Resource](#notificationdelivery-resource)
  - [Provider Controller Pattern](#provider-controller-pattern)
  - [Notification SDK](#notification-sdk)
  - [Suspicious Login Notifications](#suspicious-login-notifications)
  - [Portal Integration](#portal-integration)
  - [IAM and Access Control](#iam-and-access-control)
  - [Retention and Audit](#retention-and-audit)
  - [Observability](#observability)
- [Future Work](#future-work)
- [Implementation History](#implementation-history)
- [Drawbacks](#drawbacks)
- [Alternatives](#alternatives)
  - [Direct Provider Integration Per Service](#direct-provider-integration-per-service)
  - [User-Only Notification Targets](#user-only-notification-targets)
  - [Flat Contact Model Without Hierarchy](#flat-contact-model-without-hierarchy)
- [References](#references)

## Summary

The Notification Hub is a platform-owned routing layer that decouples platform
services from delivery channels, providers, and user preferences. Any service —
fraud, billing, compute — fires a `Notification` resource naming a target, a
category (e.g. `billing`, `security`), and a template. The hub resolves the
right contact, applies per-category channel preferences, and creates one
`NotificationDelivery` per enabled channel. Provider controllers — standalone
repos that watch `NotificationDelivery` — call external backends such as Resend
or Twilio. Services never own
provider credentials, retry logic, templating, or delivery tracking.

Contact resolution follows the [GCP Essential Contacts][gcp-essential-contacts]
model: a `NotificationContact` can be set at the organization, project, or user
level. When a notification targets a project, the hub walks up — project contact
→ organization contact → platform default — with override semantics at each
level. This is how billing, quota, and incident notifications reach the right
team even when they are not tied to a specific logged-in user. **v0 supports
user targets only**; project and organization contacts are v1 (see
[Notes / Constraints / Caveats](#notes--constraints--caveats)).

All five notification resources are **cluster-scoped**, so deleting a project
or organization does not cascade-delete the notifications sent about it. Cluster
scope is not the retention mechanism: notification objects expire after a TTL,
and the durable audit record lives in the activity system (see
[Retention and Audit](#retention-and-audit)). How tenant requests are limited to
their own objects is covered in
[Tenancy and Parent Contexts](#tenancy-and-parent-contexts).

v0 ships email delivery only, using `resend-provider` extended to watch
`NotificationDelivery`. The concrete first use case is suspicious login
notifications sent by the fraud service. SMS, push, in-app inbox, and additional channel
types are future work.

## Motivation

The platform already delivers email through a pluggable provider controller
pattern: `resend-provider` reconciles the existing `Email` CRD and calls the
Resend API. (`loops-provider` reconciles `Contact` and `ContactGroup` only and
does not send email.) However, this capability is not surfaced to other services through a shared,
opinionated interface. Each service that needs to notify a user must
understand which CRDs to create, which provider is configured, and how to
resolve who to notify for a given project or organization. None of that should
be a per-service concern.

At the same time, notifications that are not tied to individual users —
quota-limit warnings, billing threshold alerts, incident communications — have
no clean model today. Binding them to a user identity is the wrong design:
the relevant contact for a billing alert on a project is whoever the project
owner has designated as the billing contact, not the user who happened to trigger
a quota check. Without a hierarchy-aware contact model, services either
hard-code user IDs, skip notifications entirely, or build bespoke resolution
logic that diverges over time.

The immediate trigger for this enhancement is a concrete, well-scoped use case:
notifying users when a suspicious login is detected. Suspicious login detection
belongs to the fraud service: its provisional design
(`fraud/docs/enhancements/fraudulent-login.md`) has fraud evaluate the login and
create a high-priority `Email` directly. This enhancement moves that send to a
`Notification` in the `security` category (see
[Suspicious Login Notifications](#suspicious-login-notifications)). These
notifications are user-scoped and need no hierarchy resolution, which makes
them the right starting point for validating the end-to-end architecture before
tackling org/project targeting.

### Goals

- Provide a single, shared notification path that any platform service can adopt
  in five lines of Go without knowing about providers, channels, or preferences.
- Model contacts at the organization, project, and user level with
  hierarchy-aware resolution following the [GCP Essential Contacts][gcp-essential-contacts]
  pattern, so that billing, quota, and incident notifications reach the right
  team without being tied to a specific user. v0 ships the user level; project
  and organization contacts are v1.
- Enforce per-category channel preferences: each contact can configure which
  channels are active for each notification category. A contact cannot opt out
  of the `security` category entirely, but chooses which channels it uses.
- Suppress delivery to opted-out channels and record the
  suppression in `Notification` status, so the record is durable even when
  delivery does not occur.
- Keep provider credentials, retry logic, and backend API details entirely inside
  provider controller repos. No service other than a provider controller ever
  holds provider credentials.
- Ship a concrete v0 use case — suspicious login notifications — to validate the
  end-to-end architecture before expanding channel types.

### Non-Goals

- **Project and organization contacts in v0.** v0 does not solve the project
  and organization case; see
  [One Contact Per Subject](#one-notificationcontact-per-subject-in-v0).
- **SMS, push (iOS/Android), and in-app inbox delivery in v0.** The architecture
  is designed to support these channels; they are explicitly deferred to v1+.
- **Real-time in-app delivery via WebSocket or SSE.** The in-app channel will
  initially be a persistent inbox model. Real-time push is future work.
- **Broadcast or marketing-blast notifications.** The hub routes per-target
  transactional notifications. Broadcast campaigns are a different product concern.
- **Admin-managed custom notification categories.** The category set is a fixed
  platform enum in v0. Self-serve category management is deferred.
- **Detecting suspicious logins.** Detection is owned by the fraud service. The
  hub assumes the caller has already determined a login is suspicious.
- **Notification analytics or delivery reporting beyond status conditions.**
  Aggregate delivery dashboards are not part of this enhancement.

## Relationship to the Existing Notification API

`notification.miloapis.com/v1alpha1` already exists in milo
(`pkg/apis/notification/v1alpha1`) with `Contact`, `Email`, `EmailTemplate`,
`EmailBroadcast`, and the `ContactGroup*` types. milo creates a `Contact` for
every user (`internal/controllers/iam/usercontact_controller.go`), and
`resend-provider` reconciles `Email`. Today milo IAM, billing, crm, and fraud
create `Email` directly.

This proposal adds `Notification` as the send path for platform services.
`resend-provider` would gain a `NotificationDelivery` reconciler alongside its
`Email` reconciler, and `NotificationTemplate` keeps parity with `EmailTemplate`
(HTML body, plain-text body, typed variables).

The following are not decided yet and must be settled before this enhancement
moves to `implementable`:

1. **`NotificationContact` vs `Contact`.** Whether contacts and preferences
   should be a new type, as written here, or added to the existing `Contact`
   (as [milo#688][issue-688] proposed with phone and preferences). If a second
   type is kept, the doc must say why.
2. **What happens to `Email` and `EmailTemplate`,** and the migration path for
   the services that create `Email` today (milo IAM, billing, crm, fraud).
3. **Which repo owns the `notification.miloapis.com` API group** once its types
   live in both milo and this repo.

## Proposal

The hub introduces five new resources in the `notification.miloapis.com`
API group:

**`NotificationContact`** is cluster-scoped and represents a contact point at a
specific level of the resource hierarchy — user, project, or organization (v0:
user only). It
carries per-category channel preferences and, from v1, channel addresses. A v0
user contact has no address: the hub reads the user's verified email from the
`User` at send time. A mandatory `spec.subjectRef` field associates the contact
with the resource it belongs to: a `User`, a `Project`, or an `Organization`.
All three subject types are cluster-scoped resources, so `NotificationContact`
is cluster-scoped to match.

**`Notification`** is the send request. A service creates a `Notification` CR
specifying a target (v0: `UserRef`), a category, a priority, a required
`dedupKey`, and a `NotificationTemplate` reference with template variables. The
hub controller resolves the contact, enforces preferences, and creates one
`NotificationDelivery` per enabled channel. Services never create
`NotificationDelivery` resources or talk to providers.

**`NotificationTemplate`** is a reusable template with per-channel content
blocks — email subject, HTML body and plain-text body, SMS body, push title and
body — and typed variable declarations, matching `EmailTemplate`. It can pin a
specific `NotificationProviderClass` with `spec.providerClassRef`. The hub
renders the template; provider controllers receive rendered content.

**`NotificationProviderClass`** is a cluster-scoped operator-configured resource
that registers a delivery provider for a specific channel. It names the channel
(`email`, `sms`, `push`, `inApp`), the provider identifier, and carries a
`spec.parametersRef` pointing to a provider-owned configuration resource (e.g.
`ResendProviderConfig`) that holds public settings only; credentials stay in
`Secret` objects. The hub reads `NotificationProviderClass` to select the
right provider when creating a `NotificationDelivery`; the portal lists them to
discover which channels are available to users. This is the same
`parametersRef` extensibility pattern used by `PaymentMethodClass` in billing —
adding a new provider never requires changes to the hub or to any core CRD
schema.

**`NotificationDelivery`** is created by the hub — one per enabled channel per
`Notification`. It carries the resolved contact address, the rendered content,
and a `spec.providerClassRef` that pins it to the `NotificationProviderClass`
selected for delivery. Provider controllers watch `NotificationDelivery`
resources whose `spec.providerClassRef` points to a class they own. This is the
only way providers select deliveries, so two email providers (for example
Resend and Postmark) can coexist without conflicting.

### How It Works

The following sequence describes the end-to-end flow from the fraud service
flagging a suspicious login to an email landing in the user's inbox.

**1. Service sends a Notification.**

The fraud service flags a login as suspicious. It uses the notification SDK to
create a cluster-scoped `Notification` resource:

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: Notification
metadata:
  name: suspicious-login-alert-9f4e2a1b   # derived from dedupKey by the SDK
spec:
  dedupKey: "fraud:suspicious-login:evt_8f3k2"
  target:
    userRef:
      name: jsmith
  category: security
  priority: high
  templateRef:
    name: suspicious-login-alert
  variables:
    device: "Chrome on macOS"
    location: "São Paulo, BR"
    time: "2026-06-03T14:22:00Z"
```

The SDK requires `dedupKey` and derives `metadata.name` from it
(`<template>-<hash of dedupKey>`), then applies the object. A caller that
retries `Send` for the same event applies the same object again instead of
creating a second notification, so the user gets one email. The fraud service
never references a provider, a channel, or a contact address.

**2. Hub controller resolves the NotificationContact.**

The hub controller watches all cluster-scoped `Notification` resources. On
observing the new resource, it lists cluster-scoped `NotificationContact`
resources filtered by `spec.subjectRef.kind=User` and
`spec.subjectRef.name=jsmith` to get the user's preferences, or uses default
preferences if none exists. The address always comes from the `User`: the hub
reads `User.spec.email` at send time and requires
`User.status.emailVerification: Verified` (see
[Contact Resolution and Hierarchy](#contact-resolution-and-hierarchy)).

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationContact
metadata:
  name: jsmith
spec:
  subjectRef:
    kind: User
    name: jsmith
  preferences:
    - category: security
      channels: [email]
    - category: billing
      channels: [email]
    - category: incidents
      channels: [email]
    - category: product-updates
      channels: []   # opted out
```

**3. Hub controller applies preference enforcement.**

The hub controller evaluates the resolved contact's preferences against the
requested category. If the contact has no channel enabled for the category,
the controller sets `status.phase: Suppressed` and records a condition
explaining the suppression. No `NotificationDelivery` is created.

`security` follows the same rule, with one difference: a contact cannot list
zero channels for `security` (the `NotificationContact` webhook rejects it), so
a `security` notification always reaches at least one channel the user chose.

**4. Hub controller creates a NotificationDelivery per channel.**

For each channel for which an address exists and delivery is not suppressed, the
hub renders the template's channel block and selects a provider class: the
template's `spec.providerClassRef` if set, otherwise the default class for that
channel (the one labeled `notification.miloapis.com/is-default-class: "true"`).
It then creates a `NotificationDelivery` as a child of the `Notification`. The
resolved address and rendered content are embedded so provider controllers
never read `NotificationContact` or `NotificationTemplate`:

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationDelivery
metadata:
  generateName: suspicious-login-email-
  ownerReferences:
    - apiVersion: notification.miloapis.com/v1alpha1
      kind: Notification
      name: suspicious-login-alert-9f4e2a1b
      controller: true
      blockOwnerDeletion: false
spec:
  channel: email
  providerClassRef:
    name: resend-default
  resolvedAddress: "jane.smith@example.com"
  category: security
  priority: high
  content:
    email:
      subject: "Suspicious login detected on your account"
      htmlBody: |
        <p>We detected a sign-in to your account from a device or location
        we didn't recognize.</p> ...
      textBody: |
        We detected a sign-in to your account from a device or location
        we didn't recognize. ...
  notificationRef:
    name: suspicious-login-alert-9f4e2a1b
```

**5. Provider controller delivers via the channel backend.**

The `resend-provider` controller watches `NotificationDelivery` resources whose
`spec.providerClassRef` names a class with `provider: resend`. It calls the
Resend API with `spec.resolvedAddress` and the rendered `spec.content.email`,
and patches status:

```yaml
status:
  phase: Delivered
  providerMessageId: "msg_3Kp9xAb"
  deliveredAt: "2026-06-03T14:22:04Z"
```

A future `twilio-provider` watches `NotificationDelivery` resources whose
`spec.providerClassRef` names a class with `provider: twilio`. No hub changes
are required when it is deployed.

**6. Hub controller aggregates status.**

The hub controller watches its child `NotificationDelivery` resources and rolls
up their phases into `Notification` status:

```yaml
status:
  phase: Delivered
  resolvedContact:
    name: jsmith
  channels:
    - channel: email
      phase: Delivered
      ref:
        kind: NotificationDelivery
        name: suspicious-login-email-xk9p2
```

### Why not NATS, Vector, or a gateway

We considered routing the SDK through a Vector agent (for local disk durability,
consistent with the billing pipeline) and through NATS + CloudEvents (for
decoupling and fan-out). Both were rejected because notifications have a
fundamentally different problem profile from billing events:

- **Notifications are low-frequency and event-triggered** — suspicious logins,
  quota alerts, billing thresholds. They are not a high-throughput stream where
  etcd becomes a bottleneck.
- **The `Notification` CR is the durable record of the request.** Adding NATS or
  Vector as an intermediate step means that record does not exist until a
  consumer processes the message — introducing a window where a notification can
  be silently lost if the consumer is down.
- **The SDK creating a CR gives synchronous confirmation.** The caller knows the
  notification exists in etcd before returning. An async transport trades this
  guarantee for throughput that notifications do not need.
- **Infrastructure cost without a matching problem.** A Vector DaemonSet or NATS
  JetStream cluster is justified when event rates make the Kubernetes API a
  bottleneck. At notification rates, the Kubernetes API backed by etcd is
  sufficient durability.

If notification volume ever reaches billing-event scale, the transport can be
changed without modifying the `NotificationDelivery` contract — provider
controllers and the hub are unaffected by how `Notification` CRs arrive.

![Notification Hub — Container View](../diagrams/notification-hub-containers.png)

### User Stories

#### Story 1: User Receives a Suspicious Login Alert

As a platform user, I want to be notified immediately if my account is accessed
from an unrecognized device so that I can take action to secure my account.

*Experience:* The fraud service flags a login anomaly and fires a `Notification`
with `category: security`, `priority: high`, and
`templateRef: suspicious-login-alert`. Within seconds the user receives an
email at their verified `User.spec.email`, on the channels they chose for
`security`. A user who never configured a `NotificationContact` still receives
it, with default preferences.

Stories for project and organization contacts (a project billing contact, an
organization incident escalation contact, and service teams sending quota
alerts to a project) are v1 and are listed under [Future Work](#future-work).

### Key Capabilities

#### Fire-and-Forget for Service Teams

Services create a `Notification` CR and observe its status. They never interact
with provider APIs, manage credentials, implement retry logic, or know which
channel the notification is delivered on. The hub owns all of that.

#### Hierarchy-Aware Contact Resolution (v1)

Following the [GCP Essential Contacts][gcp-essential-contacts] model, a
`NotificationContact` at the project level overrides the organization-level
contact for the same category. A contact at the organization level applies to
all projects in that organization that have not defined their own override.
Services targeting a project or organization get the right contact automatically
— they do not need to know the contact's identity at the call site.

#### Category-Based Preference Enforcement

Every `Notification` carries a category from a fixed enum: `security`,
`billing`, `incidents`, `account`, `product-updates`. Each `NotificationContact`
carries per-category channel preferences. The hub enforces these preferences
before creating any `NotificationDelivery`. A contact cannot opt out of
`security` entirely: it must list at least one channel for it.

Suppressed notifications are recorded with `status.phase: Suppressed` and a
condition explaining which category and channel combination was suppressed. The
record is durable — the notification was requested, and the suppression is
auditable.

#### Provider-Pluggable Delivery

Each delivery backend is a standalone controller repo that watches
`NotificationDelivery` resources assigned to its provider classes and calls a
backend API. Adding a new email provider requires a new repo, a
`NotificationProviderClass`, and a kustomization — no changes to the hub or its
CRD schemas. Adding a new channel type (SMS, push) requires a new channel
content block on `NotificationTemplate`, a new address field on
`NotificationContact`, and a provider class and controller for that channel.

#### Cascading Ownership

`NotificationDelivery` resources created by the hub carry `ownerReferences`
pointing to their parent `Notification`. Deleting a `Notification` cascades
deletion to all its deliveries, giving provider controllers the opportunity to cancel
in-flight deliveries via finalizers.

### Notes / Constraints / Caveats

#### Fixed Category Enum in v0

The category set — `security`, `billing`, `incidents`, `account`,
`product-updates` — is a fixed enum on the `Notification` CRD in v0. Services
cannot define custom categories. The enum is chosen to cover the observable
universe of notification types needed in v0 and v1 milestones. Custom categories
are explicitly deferred.

#### `security` Cannot Be Turned Off

Users must be reachable for account security events, so a contact cannot opt
out of `security` entirely: the `NotificationContact` webhook rejects a
`security` preference with zero channels. The user still chooses which
channels `security` uses, so once SMS exists, a user who chose email only is
not sent SMS.

#### Email-Only in v0

v0 ships with email delivery only. `NotificationTemplate` already supports
per-channel content blocks for `email`, `sms`, and `push`. A template that
omits a channel block will cause the hub to skip that channel when it becomes
supported — this is not an error.

#### v0 Sends Only to the User's Own Verified Email

Until an address is verified, the platform must not send to it; otherwise it
could be used to send mail to arbitrary addresses. v0 is therefore limited to
user targets, and the hub reads the address from the `User` at send time:
`User.spec.email`, sent only when `User.status.emailVerification` is
`Verified`. A v0 `NotificationContact` carries preferences only, with no
`email` field, so a stored address cannot go stale when the user changes their
email. Free-text addresses, such as a vendor's NOC pager
or a shared billing mailbox, need an address verification flow and arrive with
project and organization contacts in v1, which adds the `email` field back.

#### One NotificationContact Per Subject in v0

v0 does not solve the project and organization case. One contact per subject
with a single email address does not deliver what Essential Contacts provides:

- A project cannot have a billing contact and a separate technical contact.
- A project contact overrides the organization contact for every category,
  including categories it has opted out of. A project that sets `billing: []`
  suppresses billing alerts instead of falling back to the organization.
- A contact holds one email address, so a notification cannot go to more than
  one person.
- Billing accounts are not a subject kind, although billing notifications
  belong there.

Per-category contacts, multiple recipients, and billing account subjects are
[Future Work](#future-work).

### Risks and Mitigations

| Risk | Mitigation |
| ------ | ------------ |
| User target has no verified email | `security` notifications go to the terminal phase `Expired` with reason `ContactNotResolved` and are never sent later, because a late alert reads like a new login. Other categories wait in the non-terminal phase `Unresolved` and are sent if the email is verified before an expiry set in the operator config; after that they become `Expired`. Alert fires on `notification_resolution_failures_total > 0`. |
| Duplicate notifications from caller retries | `spec.dedupKey` is required. The SDK derives `metadata.name` from it, so a retried send applies the same object. |
| Preference enforcement races with contact updates | Preferences are evaluated only by the hub controller. A contact updated mid-flight applies on the next reconcile. |
| Provider controller outage silently halts delivery | `NotificationDelivery` exposes `status.phase` and conditions. The hub aggregates these into `Notification.status.channels[*].phase`. Alert fires on `notification_delivery_failures_total` by channel. |
| Template renders with missing variables | The `Notification` admission webhook checks `spec.variables` against the template's variable declarations and rejects the create if a required variable is missing or a `url` variable does not parse. No object is created, so there is no status to set. |
| Suppressed notifications are silently lost | Suppressed notifications keep `status.phase: Suppressed` and a condition until the TTL expires them, and every send and suppression is recorded in the activity system (see [Retention and Audit](#retention-and-audit)). |
| `NotificationContact` orphaned if subject is deleted while hub webhook is down | The ownerReference is set at admission time. If the hub webhook is unavailable when a contact is created, the ownerReference may be missing and the contact will not be GC'd when the subject is deleted. The validating webhook also rejects contacts for non-existent subjects — both webhooks should be treated as required (failClosed policy). |

## Design Details

### Resource Overview

| Resource | Scope | Owner | Purpose |
| --- | --- | --- | --- |
| `NotificationProviderClass` | Cluster | Operator | Registers a delivery provider for a channel; carries `parametersRef` to provider-specific config (public settings only) |
| `NotificationContact` | Cluster | Notification Hub | Contact address and per-category channel preferences at user, project, or org level |
| `Notification` | Cluster | Notification Hub | Send request: target, category, priority, dedup key, template, variables |
| `NotificationTemplate` | Cluster | Notification Hub | Per-channel content templates with typed variables; optional provider class |
| `NotificationDelivery` | Cluster | Notification Hub | One per enabled channel per Notification; carries resolved address, rendered content, and providerClassRef |

New channels do not add per-channel send CRDs: they add a content block on
`NotificationTemplate`, an address field on `NotificationContact`, and a
`NotificationProviderClass` and provider controller. Push also needs a
`PushDevice` CRD for device tokens, and the in-app inbox needs an
`InAppNotification` CRD; both are future work.

**All resources are cluster-scoped.** `User`, `Project`, and `Organization` are
cluster-scoped (`scope=Cluster`), which lets `NotificationContact` use
ownerReferences for garbage collection. Deleting a project or organization does
not cascade-delete the `Notification` and `NotificationDelivery` objects sent
about it. This is weaker than it sounds: contacts are garbage collected with
their subject, so what survives is notification history with references to a
subject that no longer exists, and that history expires with the TTL (see
[Retention and Audit](#retention-and-audit)).

`Notification` is the only resource platform services create directly.
`NotificationContact` and `NotificationTemplate` are configuration resources
managed by operators or users via the portal.

### Tenancy and Parent Contexts

Cluster scope differs from how tenant-facing resources work elsewhere in Milo:
`Contact` and `Email` are namespaced with
`discovery.miloapis.com/parent-contexts=Platform,User`, and billing's tenant
resources live in the organization namespace with
`parent-contexts=Organization`. Each notification resource declares the
contexts it is visible in:

| Resource | Parent contexts |
| --- | --- |
| `NotificationContact` | `Platform,User` (v1 adds `Organization,Project`) |
| `Notification` | `Platform,User` |
| `NotificationDelivery` | `Platform` |
| `NotificationTemplate` | `Platform` |
| `NotificationProviderClass` | `Platform` |

The `parent-contexts` annotation only controls which resource *types* appear in
API discovery for a context (milo `docs/architecture/discovery-contexts.md`).
It does not limit which *objects* a request can read. For a request in a user
context, access to a contact or notification is checked through IAM, with
`User` as the parent resource (see [IAM and Access Control](#iam-and-access-control)),
and the `NotificationContact` webhook checks ownership on writes.

**Open question:** how a list request in a user context is limited to that
user's objects for a cluster-scoped kind. `Contact` gets this from being
namespaced. If cluster-scoped kinds cannot be filtered per tenant, the
tenant-facing kinds (`NotificationContact`, `Notification`) should be
namespaced like `Contact`.

### NotificationContact Resource

`NotificationContact` is cluster-scoped. v0 admits `spec.subjectRef.kind: User`
only; project and organization contacts are v1. `User`, `Project`, and `Organization`
are all cluster-scoped resources in the Milo platform (`scope=Cluster` in their
kubebuilder markers). `NotificationContact` follows the same scope so that
ownerReferences can be used for native Kubernetes garbage collection — a
cluster-scoped resource can own another cluster-scoped resource without
restriction. A contact for a user represents the
user's personal contact point. A contact for a project represents the project's
designated contact and overrides the organization contact when a notification
targets that project. A contact for an organization is the fallback for all
projects in the organization that have not registered their own override.

The mandatory `spec.subjectRef` field binds a contact to its subject. The hub
controller indexes contacts by subject for efficient lookup.

**Spec fields:**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `subjectRef.kind` | enum | Yes | The kind of the resource this contact belongs to. One of `User`, `Project`, `Organization`. v0: `User` only. |
| `subjectRef.name` | string | Yes | The name of the subject resource. Must reference an existing resource of the given kind. |
| `email` | string | No | Email address for project and organization contacts (v1). Not present on v0 user contacts: the hub reads the user's address from `User.spec.email` at send time. |
| `phone` | string | No | E.164-formatted phone number. Reserved for SMS in v1+. |
| `preferences` | list | No | Per-category channel preference rules. A category with no entry has all channels enabled, except `product-updates`, which is off. |
| `preferences[].category` | enum | Yes | One of `security`, `billing`, `incidents`, `account`, `product-updates`. |
| `preferences[].channels` | list | Yes | Channels enabled for this category. Empty list means opted out of all channels for this category. Must not be empty for `security`. |

**Example — user contact with selective preferences:**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationContact
metadata:
  name: jsmith
spec:
  subjectRef:
    kind: User
    name: jsmith
  preferences:
    - category: security
      channels: [email]
    - category: billing
      channels: [email]
    - category: incidents
      channels: [email]
    - category: account
      channels: [email]
    - category: product-updates
      channels: []   # opted out (also the default)
```

**Example — project contact delegating billing alerts (v1):**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationContact
metadata:
  name: acme-prod
spec:
  subjectRef:
    kind: Project
    name: acme-prod
  email: "billing-alerts@acme.example.com"
  preferences:
    - category: billing
      channels: [email]
    - category: incidents
      channels: [email]
```

**Example — organization contact as fallback (v1):**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationContact
metadata:
  name: acme-corp
spec:
  subjectRef:
    kind: Organization
    name: acme-corp
  email: "platform-ops@acme.example.com"
  preferences:
    - category: incidents
      channels: [email]
    - category: billing
      channels: [email]
```

**Ownership and garbage collection:**

Because `User`, `Project`, and `Organization` are all cluster-scoped, the hub's
admission webhook sets an `ownerReference` on every `NotificationContact`
pointing to the resource named in `spec.subjectRef`. Kubernetes garbage
collection cascades the deletion of the contact when the subject is removed —
no finalizer controller or external cleanup logic is required.

```yaml
metadata:
  name: acme-prod
  ownerReferences:
    - apiVersion: resourcemanager.miloapis.com/v1alpha1
      kind: Project
      name: acme-prod
      uid: "a1b2c3d4-..."
      blockOwnerDeletion: true
```

The ownerReference is injected by the defaulting webhook at creation time and is
immutable thereafter.

**Admission validation:**

The validating webhook rejects a `NotificationContact` when:

1. `spec.subjectRef` does not resolve to an existing resource, preventing
   orphaned contacts.
2. The caller is not allowed to manage contacts for the subject. Without this
   check, anyone who can create a `NotificationContact` could register as the
   contact for someone else's user, project, or organization and receive its
   security and billing notifications. For user contacts, the caller must be
   the user, the same check milo's contact webhooks make with
   `ValidateContactOwnership`. For project and organization contacts (v1), the
   caller must be allowed to manage the project or organization, checked
   through IAM.
3. Another `NotificationContact` already exists for the same subject. There is
   one contact per subject.
4. A v0 user contact sets `email`. The address comes from the `User`.
5. A `security` preference lists zero channels.

**Status conditions:**

| Condition | Status | Reason | Meaning |
| --- | --- | --- | --- |
| `Ready` | `True` | `ContactReady` | Contact is valid and resolvable |
| `Ready` | `False` | `InvalidEmail` | Email field does not parse as a valid address (v1 contacts) |
| `Ready` | `False` | `InvalidPhone` | Phone field does not parse as E.164 |
| `Ready` | `False` | `SubjectNotFound` | The resource named in `spec.subjectRef` does not exist |

### Notification Resource

`Notification` is cluster-scoped. Services create it without a namespace. The
target is expressed via `spec.target`, referencing cluster-scoped subject
resources (`User`, `Project`, or `Organization`) by name. v0 admits `userRef`
only. Because all subjects
and all notification resources are cluster-scoped, no cross-scope inconsistencies
exist and ownerReferences work uniformly throughout the resource graph.

**Spec fields:**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `dedupKey` | string | Yes | Idempotency key, unique per logical event. The SDK derives `metadata.name` from it, so a retried send applies the same object instead of creating a second one. |
| `target.userRef.name` | string | Conditional | Target user. Mutually exclusive with `projectRef` and `orgRef`. |
| `target.projectRef.name` | string | Conditional | Target project (v1). Hub resolves the project-level contact, falling back to org. |
| `target.orgRef.name` | string | Conditional | Target organization (v1). Hub resolves the org-level contact. |
| `category` | enum | Yes | `security`, `billing`, `incidents`, `account`, or `product-updates`. |
| `priority` | enum | No | `low`, `normal` (default), or `high`, matching `Email.spec.priority`. Passed through to the delivery. |
| `templateRef.name` | string | Yes | Name of the cluster-scoped `NotificationTemplate`. |
| `variables` | map[string]string | No | Key-value pairs interpolated into the template. Must satisfy the template's variable declarations. |

**The spec is immutable.** The validating webhook rejects updates to `spec`; the
hub reports progress through `status` only.

**Status fields:**

| Field | Type | Description |
| --- | --- | --- |
| `phase` | enum | `Pending`, `Unresolved`, `Delivering`, `Delivered`, `PartiallyDelivered`, `Suppressed`, `Failed`, `Expired` |
| `resolvedContact.name` | string | Name of the cluster-scoped `NotificationContact` used for this delivery |
| `channels` | list | Per-channel delivery status |
| `channels[].channel` | enum | Channel type (`email`, `sms`, `push`, `inApp`) |
| `channels[].phase` | enum | `Pending`, `Delivered`, `Failed`, `Suppressed` |
| `channels[].ref` | object | Reference to the child `NotificationDelivery` (`kind`, `name`) |
| `conditions` | list | Standard Kubernetes condition list |
| `observedGeneration` | int | Generation last observed by the hub controller |

**Example — delivered notification:**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: Notification
metadata:
  name: suspicious-login-alert-9f4e2a1b
spec:
  dedupKey: "fraud:suspicious-login:evt_8f3k2"
  target:
    userRef:
      name: jsmith
  category: security
  priority: high
  templateRef:
    name: suspicious-login-alert
  variables:
    device: "Chrome on macOS"
    location: "São Paulo, BR"
    time: "2026-06-03T14:22:00Z"
status:
  phase: Delivered
  resolvedContact:
    name: jsmith
  channels:
    - channel: email
      phase: Delivered
      ref:
        kind: NotificationDelivery
        name: suspicious-login-email-xk9p2
  conditions:
    - type: ContactResolved
      status: "True"
      reason: ContactFound
      message: "Resolved contact 'jsmith' for User 'jsmith'."
    - type: Delivered
      status: "True"
      reason: AllChannelsDelivered
      message: "All 1 channel(s) delivered successfully."
```

**Example — suppressed notification:**

```yaml
status:
  phase: Suppressed
  resolvedContact:
    name: jsmith
  channels:
    - channel: email
      phase: Suppressed
  conditions:
    - type: ContactResolved
      status: "True"
      reason: ContactFound
      message: "Resolved contact 'jsmith' for User 'jsmith'."
    - type: Delivered
      status: "False"
      reason: AllChannelsSuppressed
      message: "Category 'product-updates' has no enabled channels for the resolved contact."
```

**Delivery failures and terminal states:**

- Provider controllers retry transient delivery failures with backoff, up to a
  retry limit set in the provider config. A delivery is terminally `Failed`
  when the provider returns a non-retryable error (invalid address, hard
  bounce, policy rejection) or the retry limit is reached.
- A `Notification` is `Failed` when none of its deliveries succeeded and at
  least one is terminally failed, and `PartiallyDelivered` when some succeeded
  and some failed.
- When the hub cannot resolve a verified address (reason
  `ContactNotResolved`):
  - A `security` notification goes straight to `Expired`, a terminal phase,
    and is never sent later. An alert about a login days ago would read like
    a new login.
  - Any other notification goes to `Unresolved`, which is not terminal. The
    hub re-reconciles it when the target `User` changes and sends it if the
    email becomes verified. If that has not happened by an expiry set in the
    operator config, it becomes `Expired`.
- Terminal phases are `Delivered`, `PartiallyDelivered`, `Suppressed`,
  `Failed`, and `Expired`. Only terminal notifications are removed by TTL
  cleanup (see [Retention and Audit](#retention-and-audit)).
- Because the spec is immutable, re-sending after a terminal failure means
  creating a new `Notification` with a new `dedupKey`.

### NotificationTemplate Resource

`NotificationTemplate` is cluster-scoped. It carries per-channel content
blocks and typed variable declarations, matching the existing `EmailTemplate`.
The hub renders the block for the channel it is delivering on and puts the
rendered content on the `NotificationDelivery`, so rendering happens once, in
the hub, not in every provider repo. A
template that omits a channel block causes the hub to skip that channel when it
is supported — this is not an error, and allows templates to be written before
all channel types are deployed.

**Spec fields:**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `variables[].name` | string | Yes | Variable name used in the content blocks. |
| `variables[].required` | bool | Yes | Whether a `Notification` must supply the variable. Validated at admission. |
| `variables[].type` | enum | No | `string` (default) or `url`. A `url` value must parse as a URL. Validated at admission. |
| `providerClassRef.name` | string | No | `NotificationProviderClass` to use for notifications from this template. Unset means the default class for each channel. |
| `channels.email.subject` | string | Conditional | Email subject line. Go template syntax. Required if `channels.email` is present. |
| `channels.email.htmlBody` | string | Conditional | Email body in HTML. Go template syntax. Required if `channels.email` is present. |
| `channels.email.textBody` | string | No | Email body in plain text. Go template syntax. |
| `channels.sms.bodyTemplate` | string | No | SMS message body. Go template syntax. Reserved for v1+. |
| `channels.push.title` | string | No | Push notification title. Go template syntax. Reserved for v1+. |
| `channels.push.bodyTemplate` | string | No | Push notification body. Go template syntax. Reserved for v1+. |

**Example — suspicious login template:**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationTemplate
metadata:
  name: suspicious-login-alert
spec:
  variables:
    - name: device
      required: true
      type: string
    - name: location
      required: true
      type: string
    - name: time
      required: true
      type: string
  channels:
    email:
      subject: "Suspicious login detected on your account"
      htmlBody: |
        <p>We detected a sign-in to your account from a device or location
        we didn't recognize.</p>
        <ul>
          <li><strong>Device:</strong> {{ .device }}</li>
          <li><strong>Location:</strong> {{ .location }}</li>
          <li><strong>Time:</strong> {{ .time }}</li>
        </ul>
        <p>If this was you, no action is needed. If you don't recognize
        this activity, please change your password immediately and review
        your active sessions.</p>
      textBody: |
        We detected a sign-in to your account from a device or location
        we didn't recognize.

        Device: {{ .device }}
        Location: {{ .location }}
        Time: {{ .time }}

        If this was you, no action is needed. If you don't recognize this
        activity, please change your password immediately and review your
        active sessions.
```

### Contact Resolution and Hierarchy

The hub controller resolves the `NotificationContact` for a given `Notification`
by walking the resource hierarchy. The walk is explicit and deterministic — the
controller follows object references, not naming conventions.

**Resolution algorithm:**

1. Read `spec.target`. Determine the target type: `UserRef`, `ProjectRef`, or
   `OrgRef`.
2. For a **`UserRef`**: list `NotificationContact` resources where
   `spec.subjectRef.kind=User` and `spec.subjectRef.name=<user>` for
   preferences, using default preferences if none exists, so a user who never
   opened the notification settings still receives security alerts. Read the
   address from `User.spec.email` at send time. If the email is not verified
   (`User.status.emailVerification` is not `Verified`), handle the notification
   as `ContactNotResolved` (see
   [Delivery failures and terminal states](#notification-resource)).
3. For a **`ProjectRef`** (v1): list `NotificationContact` resources where
   `spec.subjectRef.kind=Project` and `spec.subjectRef.name=<project>`. If found,
   use it. If not found, read the project's `spec.ownerRef` (kind
   `Organization`), then list
   contacts where `spec.subjectRef.kind=Organization` and
   `spec.subjectRef.name=<org>`. If neither exists, handle the notification as
   `ContactNotResolved`.
4. For an **`OrgRef`** (v1): list contacts where `spec.subjectRef.kind=Organization`
   and `spec.subjectRef.name=<org>` directly. If not found, handle the
   notification as `ContactNotResolved`.

The hub controller maintains an informer-backed index on `spec.subjectRef` for
efficient lookup without full-list scans. The resolved contact's name is recorded
in `status.resolvedContact.name` for auditability. No namespace is recorded
because `NotificationContact` is cluster-scoped.

This model aligns with [GCP Essential Contacts][gcp-essential-contacts] in its
key properties: contacts are set at resource boundaries, inheritance flows up
the hierarchy, and a lower-level contact overrides a higher-level one for all
categories it covers. It differs from GCP in that a single contact resource
covers all categories, rather than GCP's model of assigning contacts per
category per level. The consequences are listed in
[One NotificationContact Per Subject in v0](#one-notificationcontact-per-subject-in-v0).

### Category-Based Routing and Preference Enforcement

After resolving the contact, the hub controller evaluates per-category channel
preferences before creating any child CRDs.

**Preference evaluation logic:**

1. Find the preference entry in the resolved contact's `spec.preferences` where
   `category` matches `spec.category`.
   - If no preference entry exists for the category, treat all configured
     channels as enabled, except for `product-updates`, which is off unless
     the contact opts in. Product updates are marketing mail, and sending it
     without an opt-in is a consent decision, not a hub default.
   - If a preference entry exists, deliver only to channels listed in
     `channels`. An empty `channels` list means fully opted out. This cannot
     happen for `security`, which the contact webhook requires to list at
     least one channel.
2. For each channel that is enabled and has a configured address on the contact,
   create a child `NotificationDelivery` with the resolved address and rendered
   content embedded.
3. If no channel is enabled or no address exists for any enabled channel, set
   `status.phase: Suppressed` and record a condition.

**Admission webhook behavior:**

The `Notification` admission webhook does not resolve contacts or evaluate
preferences, and it cannot write status: with the status subresource enabled,
status is dropped on create. It only rejects malformed requests: no target or
more than one, a v1 target in v0, a missing `dedupKey`, a missing template, a
missing required variable, or a `url` variable that does not parse. A rejected
request creates no object. Suppression is decided by the hub controller and
recorded in `status`.

### NotificationProviderClass Resource

`NotificationProviderClass` is cluster-scoped and created by platform operators.
It registers a delivery provider for a specific channel, names the provider, and
carries a `spec.parametersRef` pointing to a provider-owned configuration
resource that holds provider-specific public settings (sender addresses, app
bundle IDs). The configuration resource carries no credentials: API keys stay
in `Secret` objects, the same rule billing applies to `StripeProviderConfig`. `NotificationProviderClass` itself has no provider-specific fields
— all provider config lives in the referenced resource. This follows the same
`parametersRef` extensibility pattern as `PaymentMethodClass` in billing and the
Kubernetes Gateway API's `GatewayClass`.

A `NotificationProviderClass` is designated as the default for its channel by
the label `notification.miloapis.com/is-default-class: "true"`, matching
billing's `billing.miloapis.com/is-default-class`, so the hub can find the
default with a label selector. The hub uses the default class for a channel
unless the `NotificationTemplate` sets `spec.providerClassRef`. Only one class
may hold the default label per channel.

**Spec fields:**

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `channel` | enum | Yes | The delivery channel this class handles. One of `email`, `sms`, `push`, `inApp`. |
| `provider` | string | Yes | Provider identifier (e.g. `resend`, `postmark`, `twilio`, `apns`, `fcm`). Identifies which provider controller owns the class. |
| `parametersRef.group` | string | Yes | API group of the provider-specific configuration resource. |
| `parametersRef.kind` | string | Yes | Kind of the provider-specific configuration resource. |
| `parametersRef.name` | string | Yes | Name of the provider-specific configuration resource. |

**Example — Resend as the default email provider:**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationProviderClass
metadata:
  name: resend-default
  labels:
    notification.miloapis.com/is-default-class: "true"
spec:
  channel: email
  provider: resend
  parametersRef:
    group: resend.notification.miloapis.com
    kind: ResendProviderConfig
    name: default
```

**Example — Postmark as a secondary email provider:**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationProviderClass
metadata:
  name: postmark-marketing
spec:
  channel: email
  provider: postmark
  parametersRef:
    group: postmark.notification.miloapis.com
    kind: PostmarkProviderConfig
    name: default
```

A template selects this class with `spec.providerClassRef: {name: postmark-marketing}`.

**Example — Twilio for SMS (v1+):**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationProviderClass
metadata:
  name: twilio-default
  labels:
    notification.miloapis.com/is-default-class: "true"
spec:
  channel: sms
  provider: twilio
  parametersRef:
    group: twilio.notification.miloapis.com
    kind: TwilioProviderConfig
    name: default
```

The portal lists all `NotificationProviderClass` resources to discover which
channels are available on the platform. It follows `parametersRef` to read the
public provider settings it needs to render channel-specific UI (for
example, a push provider config might expose app bundle IDs for device
registration flows).

### NotificationDelivery Resource

`NotificationDelivery` is cluster-scoped and created by the hub — one per
enabled channel per `Notification`. It carries everything a provider controller
needs to deliver a notification: the channel type, the resolved contact address,
and the rendered content. Provider controllers never read `NotificationContact`
or `NotificationTemplate`; the hub resolves the address, renders the content,
and embeds both here.

An ownerReference back to the parent `Notification` (with
`blockOwnerDeletion: false`) deletes the delivery with its parent.

**Spec fields:**

| Field | Type | Description |
| --- | --- | --- |
| `channel` | enum | Channel type: `email`, `sms`, `push`, `inApp`. Informational; providers do not select on it. |
| `providerClassRef.name` | string | Name of the `NotificationProviderClass` selected for this delivery. The only field provider controllers select on. |
| `resolvedAddress` | string | Contact address for this channel resolved by the hub (email address or E.164 phone number) |
| `content.email.subject` | string | Rendered email subject |
| `content.email.htmlBody` | string | Rendered HTML email body |
| `content.email.textBody` | string | Rendered plain-text email body |
| `category` | enum | Notification category, passed through for provider-side context |
| `priority` | enum | Priority, passed through from the `Notification` |
| `notificationRef.name` | string | Name of the parent `Notification` |

**Status fields:**

| Field | Type | Description |
| --- | --- | --- |
| `phase` | enum | `Pending`, `Delivered`, `Failed` |
| `providerMessageId` | string | Provider-assigned message ID for deduplication and tracking |
| `deliveredAt` | time | Timestamp from the provider's delivery acknowledgment |
| `conditions` | list | Standard Kubernetes condition list |

**Example:**

```yaml
apiVersion: notification.miloapis.com/v1alpha1
kind: NotificationDelivery
metadata:
  name: suspicious-login-email-xk9p2
  ownerReferences:
    - apiVersion: notification.miloapis.com/v1alpha1
      kind: Notification
      name: suspicious-login-alert-9f4e2a1b
      controller: true
      blockOwnerDeletion: false
spec:
  channel: email
  providerClassRef:
    name: resend-default
  resolvedAddress: "jane.smith@example.com"
  category: security
  priority: high
  content:
    email:
      subject: "Suspicious login detected on your account"
      htmlBody: |
        <p>We detected a sign-in to your account ...</p>
      textBody: |
        We detected a sign-in to your account ...
  notificationRef:
    name: suspicious-login-alert-9f4e2a1b
status:
  phase: Delivered
  providerMessageId: "msg_3Kp9xAb"
  deliveredAt: "2026-06-03T14:22:04Z"
```

### Provider Controller Pattern

A provider controller is a standalone service that watches `NotificationDelivery`
resources assigned to its provider classes, calls its external backend with the
rendered content, and patches `NotificationDelivery` status. The hub never changes when a
new provider or channel is added.

**Responsibilities of a provider controller:**

1. Watch `NotificationDelivery` resources where `spec.providerClassRef.name`
   matches a `NotificationProviderClass` the controller owns (identified by
   `spec.provider`). This is the only selection mechanism, and it is how two
   email providers coexist: `resend-provider` picks up deliveries with
   `providerClassRef: resend-default`; a Postmark provider picks up those with
   `providerClassRef: postmark-marketing`.
2. Call the external backend API using `spec.resolvedAddress` as the
   destination and `spec.content` as the message. Providers do not render
   templates. Credentials come from a `Secret` referenced by the provider
   config — never hardcoded or placed on a CRD.
3. Patch `NotificationDelivery` status with `phase: Delivered` or
   `phase: Failed`, a provider message ID, and a delivery timestamp. Retry
   transient failures as described in
   [Delivery failures and terminal states](#notification-resource).

**Adding a new provider — Postmark for email:**

1. A `PostmarkProviderConfig` CRD and a `postmark-provider` controller repo.
2. A `NotificationProviderClass` for `channel: email, provider: postmark`
   with `parametersRef` pointing to a `PostmarkProviderConfig`.
3. A kustomization deploying the controller and its credentials.
4. Zero changes to the hub, `Notification`, `NotificationDelivery`, or
   `NotificationTemplate`.

**Adding a new channel — Twilio SMS (v1+):**

1. A `TwilioProviderConfig` CRD and a `twilio-provider` controller repo.
2. A `NotificationProviderClass` for `channel: sms, provider: twilio`.
3. A kustomization with the Twilio credentials.
4. Zero changes to the hub. Once a `NotificationProviderClass` exists for `sms`
   and contacts carry `spec.phone`, the hub automatically creates
   `NotificationDelivery` resources for the SMS channel.

**Reference implementation:**

`resend-provider` is the v0 reference implementation: it watches
`NotificationDelivery` filtered by `spec.providerClassRef` and delivers via the
Resend API. It is the only email delivery provider today; `loops-provider`
reconciles `Contact` and `ContactGroup` only and sends no email.

### Notification SDK

The hub provides a Go SDK that platform services use to fire notifications. The
SDK wraps a Kubernetes client and abstracts CRD creation.

```go
// NotificationClient is the entry point for sending notifications.
type NotificationClient interface {
    Send(ctx context.Context, req SendRequest) (*NotificationRef, error)
}

// SendRequest is the input to a notification send.
type SendRequest struct {
    // DedupKey is required and unique per logical event. The SDK rejects a
    // Send without it and derives the Notification name from it, so retrying
    // Send for the same event does not create a second notification.
    DedupKey string
    // Target identifies who to notify. Exactly one of UserRef, ProjectRef,
    // or OrgRef must be set. v0 accepts UserRef only.
    Target NotificationTarget
    // Category is the notification category. Determines preference enforcement.
    Category Category
    // Priority is low, normal, or high. Empty means normal.
    Priority Priority
    // TemplateRef names the cluster-scoped NotificationTemplate to use.
    TemplateRef string
    // Variables are interpolated into the template by the hub.
    Variables map[string]string
}

// NotificationTarget identifies the notification recipient.
// Exactly one field must be set.
type NotificationTarget struct {
    UserRef    *corev1.LocalObjectReference
    ProjectRef *corev1.LocalObjectReference
    OrgRef     *corev1.LocalObjectReference
}

// Category is the notification category enum.
type Category string

const (
    CategorySecurity       Category = "security"
    CategoryBilling        Category = "billing"
    CategoryIncidents      Category = "incidents"
    CategoryAccount        Category = "account"
    CategoryProductUpdates Category = "product-updates"
)

// Priority matches Email.spec.priority.
type Priority string

const (
    PriorityLow    Priority = "low"
    PriorityNormal Priority = "normal"
    PriorityHigh   Priority = "high"
)

// NotificationRef is returned from a successful Send call.
type NotificationRef struct {
    Name string
}
```

**Example usage — fraud service flags a suspicious login:**

```go
ref, err := notifClient.Send(ctx, notification.SendRequest{
    DedupKey: fmt.Sprintf("fraud:suspicious-login:%s", event.ID),
    Target: notification.NotificationTarget{
        UserRef: &corev1.LocalObjectReference{Name: user.Name},
    },
    Category:    notification.CategorySecurity,
    Priority:    notification.PriorityHigh,
    TemplateRef: "suspicious-login-alert",
    Variables: map[string]string{
        "device":   event.DeviceDescription,
        "location": event.GeoLocation,
        "time":     event.OccurredAt.Format(time.RFC3339),
    },
})
if err != nil {
    return fmt.Errorf("sending suspicious login notification: %w", err)
}
```

The fraud service never references Resend, email addresses, or contact
resolution logic. The SDK call is the entire integration surface.

A Node/TypeScript client (`@datum-cloud/notification-client`, generated from
OpenAPI) is planned for v1+ to support portal and external service integrations.

### Suspicious Login Notifications

v0 introduces suspicious login notification as the concrete first use case.
Suspicious login detection is owned by the fraud service. Its provisional
design (`fraud/docs/enhancements/fraudulent-login.md`) has fraud evaluate the
login and create a high-priority `Email` directly. With the hub, fraud creates a
`Notification` with `category: security` and `priority: high` through the SDK
instead. The detection logic stays in the fraud service; this enhancement
defines what happens after a caller has decided a notification should be sent.

The hub architecture is intentionally agnostic to the source of the trigger.
Any service with permission to create a `Notification` resource can fire a
notification.

### Portal Integration

The portal exposes a "Notifications" section in user account settings that
allows users to:

1. **Discover available channels** — the portal lists all `NotificationProviderClass`
   resources to determine which channels (`email`, `sms`, `push`, `inApp`) are
   active on the platform. Only channels with at least one deployed
   `NotificationProviderClass` are shown. For each channel, the portal follows
   `spec.parametersRef` to read public provider settings it needs for UI
   rendering (e.g. a push provider config exposes app bundle IDs for device
   registration).
2. **View and update their `NotificationContact`** — contact fields are rendered
   per available channel. An email field is shown only if an email
   `NotificationProviderClass` exists; a phone field only if an SMS class exists.
   In v0 the email shown is the user's verified `User.spec.email`, read-only;
   the contact itself stores no address.
3. **Manage per-category channel preferences** — a matrix of category rows and
   channel columns with checkboxes, driven by the set of available channels
   discovered from `NotificationProviderClass`. The `security` row must keep at
   least one channel. `product-updates` starts unchecked.
4. **View recent notifications** — a list of `Notification` resources where
   `spec.target.userRef.name` matches the authenticated user, showing category,
   template name, status, and timestamp.

Project-owner and organization-owner UX for managing project- and org-level
contacts ships with v1, following the same pattern in the project and
organization settings sections.

### IAM and Access Control

Access in Milo goes through IAM, not per-service Kubernetes RBAC. The service
ships `ProtectedResource` and `Role` manifests in `config/components/iam`, as
billing does. The portal is not a principal: it acts as the signed-in user.

**Protected resources:**

| Resource | Parent resources |
| --- | --- |
| `Notification` | `User` (v0) |
| `NotificationContact` | `User` (v0); `Project`, `Organization` (v1) |
| `NotificationDelivery` | none (platform only) |
| `NotificationTemplate` | none (platform only) |
| `NotificationProviderClass` | none (platform only) |

**Roles:**

| Role | Grants | Bound to |
| --- | --- | --- |
| Notification contact editor | get, list, create, update, delete `NotificationContact` | Users, for their own contact |
| Notification viewer | get, list `Notification` | Users, for notifications sent to them |
| Notification sender | create `Notification`; get `NotificationTemplate` | Platform services (fraud, billing, compute, etc.) |
| Notification provider class viewer | get, list `NotificationProviderClass` | Users (portal channel discovery) |
| Project and organization contact editors (v1) | manage `NotificationContact` for a project or organization | Project and organization owners |

Role names will follow milo's `notification-<resource>-<editor|reader>`
convention.

**Controller permissions:**

| Controller | Resource | Access |
| --- | --- | --- |
| Hub controller | `Notification`, `NotificationDelivery` | Full (owns the CRDs) |
| Hub controller | `NotificationContact` | Read; update status |
| Hub controller | `NotificationTemplate`, `NotificationProviderClass` | Read |
| Hub controller | `User`, `Project`, `Organization` | Read (contact resolution, fallback, hierarchy walk) |
| Provider controllers | `NotificationProviderClass` | Read |
| Provider controllers | `NotificationDelivery` | Read, Watch; patch status |
| Provider controllers | Provider-specific config CRDs | Full |
| Provider controllers | Credential `Secret` | Read |

Platform services cannot read `NotificationContact` resources or contact
addresses. Provider controllers cannot read `NotificationContact`,
`Notification`, or `NotificationTemplate`; they see only the deliveries
assigned to their classes. Resolved addresses are on `NotificationDelivery`,
not in `Notification` status.

### Retention and Audit

There is no cluster object lifecycle policy to rely on, so the hub cleans up
after itself:

- **TTL cleanup.** The hub deletes `Notification` objects, and with them their
  `NotificationDelivery` children, once they reach a terminal phase and are
  older than a TTL set in the operator config. `Unresolved` notifications are
  not removed until they expire. This bounds etcd growth.
- **Audit in the activity system.** Sends, suppressions, failures, and
  expiries are
  recorded through the activity service with `ActivityPolicy` resources, as
  billing ships them in `config/components/activity-policies`. That record is
  the durable audit history; the CRs are operational state.
- **User data deletion.** `NotificationDelivery.spec.resolvedAddress` holds an
  email address, and deliveries are not tied to the subject's lifecycle. The
  TTL bounds how long an address outlives a deleted user, and activity records
  do not include the address.

### Observability

Hub and provider controllers are instrumented with the [OpenTelemetry][otel-metrics]
Go metrics SDK. Metrics are exported via the OTel Prometheus exporter.

**Core metrics:**

| Metric | Type | Description |
| --- | --- | --- |
| `notification_send_requests_total` | Counter | `Notification` resources created, by category |
| `notification_resolution_failures_total` | Counter | `Notification` resources that failed contact resolution, by reason |
| `notification_suppressions_total` | Counter | `Notification` resources suppressed by preference enforcement, by category |
| `notification_delivery_attempts_total` | Counter | `NotificationDelivery` delivery attempts, by channel |
| `notification_delivery_failures_total` | Counter | `NotificationDelivery` delivery failures, by channel and reason |
| `notification_delivery_latency_seconds` | Histogram | Time from `Notification` creation to first channel `Delivered`, by channel |

**Core alert rules:**

| Alert | Condition | Severity |
| ------- | ----------- | ---------- |
| `NotificationResolutionFailures` | `notification_resolution_failures_total` rate > 0 for 5 minutes | Warning |
| `NotificationDeliveryFailures` | `notification_delivery_failures_total` rate > 0 for 5 minutes | Critical |
| `NotificationDeliveryStale` | `notification_delivery_latency_seconds` p99 > 60 seconds | Warning |

## Future Work

- **Project and organization contacts (v1).** Admit `projectRef` and `orgRef`
  targets with hierarchy resolution, behind address verification. Covers the
  deferred stories: a project owner designating a billing contact, an
  organization setting an incident escalation contact, and service teams
  sending quota alerts to a project.
- **Address verification.** A verification flow for addresses that are not the
  user's own verified email, required before project and organization contacts
  ship.
- **Per-category contacts and multiple recipients.** Separate contacts per
  category on a project (a billing contact distinct from a technical contact),
  category-level fallback to the organization, more than one recipient per
  notification, and billing accounts as a subject kind.
- **SMS delivery.** An `sms` content block on `NotificationTemplate`, a
  `twilio-provider` controller with an SMS `NotificationProviderClass`, E.164
  phone numbers on `NotificationContact` (already reserved as `spec.phone`),
  and Twilio credential management.
- **iOS push notifications.** A `push` content block on `NotificationTemplate`,
  a `PushDevice` CRD for registering APNS device tokens, and an `apns-provider`
  controller. A delivery carries one `resolvedAddress`, so a user with several
  devices gets one `NotificationDelivery` per device.
- **Android push notifications.** Same as iOS via an `fcm-provider` controller
  targeting Firebase Cloud Messaging.
- **In-app notification inbox.** `InAppNotification` CRD as a persistent,
  per-user inbox item with read state. The portal reads and renders the inbox
  and marks items read. No real-time delivery in the first iteration.
- **Unsubscribe links.** One-click unsubscribe links in emails that update the
  contact's category preferences.
- **WebSocket / SSE for real-time in-app delivery.** Once the inbox model is
  established, a real-time push layer can be added on top without changing the
  `InAppNotification` CRD schema.
- **Broadcast equivalents for SMS and push.** Sending to a category of users
  (e.g. all users in an organization for an incident announcement) across SMS and
  push channels once those channels exist.
- **TypeScript SDK.** `@datum-cloud/notification-client` generated from OpenAPI,
  for portal and external service integrations that cannot use the Go SDK.
- **Delivery receipt and analytics.** Per-notification delivery confirmation
  beyond status conditions — provider-reported open rates, bounce tracking, and
  opt-out processing from provider webhooks.

## Implementation History

- 2026-06-03: Initial enhancement proposal (synthesized from datum-cloud/enhancements#729).
- 2026-12-10: Revised from review: v0 limited to user targets at their verified
  email; idempotent sends; hub renders templates; providers select deliveries
  by `providerClassRef` only; tenancy, IAM, and retention sections added; open
  questions on the existing notification API listed.

## Drawbacks

The hub introduces a new CRD-based indirection between a service's intent ("notify
user X") and delivery. Services that create `Email` directly today would need
to migrate to creating `Notification` resources and managing `NotificationTemplate`
resources. For teams already integrated with email providers, this is a net
increase in surface area before they see the benefit of preference enforcement
and hierarchy resolution.

The hierarchy-aware contact resolution algorithm adds complexity compared to
a flat "look up the user's contact" model. Project-level and org-level contacts
must be maintained by whoever owns those resources, and a missing contact at
any level causes the notification to fail rather than fall back silently. Teams
building against the SDK must handle `ContactNotResolved` failures explicitly.

Running provider controllers as separate deployments multiplies operational
surface area. Each new provider is a new repo, a new container, new RBAC grants,
and new credentials to rotate. For small deployments where a single email
provider is sufficient, this per-provider overhead is real.

## Alternatives

### Direct Provider Integration Per Service

Each service that needs to send notifications integrates directly with an email
provider (Resend, SendGrid, etc.) using the provider's SDK.

**Rejected because:** Provider integration decisions — which provider, which
credentials, which retry policy — become per-service concerns. When the
organization changes providers, every integrated service must be updated. User
preferences are impossible to enforce because the delivery decision lives in
each service independently. Credential sprawl and lack of a durable delivery
record are additional risks. The hub pattern solves all of these at the cost
of a shared CRD layer.

### User-Only Notification Targets

Restrict `Notification.spec.target` to `userRef` only. All notifications must
identify a specific user as the recipient; services are responsible for resolving
who the right user is before firing the notification.

**Rejected as the long-term model because:** Notifications for billing thresholds, quota limits, and
incident reports are not naturally tied to a specific user — they belong to the
project or organization that owns the resource. Requiring services to pre-resolve
contacts replicates the hierarchy logic in every service and couples those
services to IAM's user directory. It also makes it impossible for a project to
designate a shared mailbox as its billing contact without creating a synthetic
user identity. The GCP Essential Contacts model, which this enhancement follows,
specifically addresses this limitation in the user-only model. v0 still starts
with user targets, because project and organization contacts need address
verification first.

### Flat Contact Model Without Hierarchy

Introduce a single `NotificationContact` resource per user and require all
notifications to resolve to a user before sending. Project-level and org-level
notifications are left to services to fan out
manually.

**Rejected because:** This was the implicit model before this enhancement and
is the exact gap that Scot Wells's review comment identified. Billing, quota, and
incident notifications that are not tied to a user have no clean delivery path
in a user-only model. The flat model forces every service to implement its own
contact lookup — and to decide what to do when the project has no members, when
the project owner has left, or when the organization wants notifications to go
to a shared inbox rather than an individual. Hierarchy resolution in the hub
solves this once, at the right layer.

## References

- [GCP Essential Contacts — resource-level notification contacts][gcp-essential-contacts]
- [milo-os/milo#688 — Extend notification system][issue-688]
- [OpenTelemetry metrics specification][otel-metrics]

<!-- Internal references -->
[issue-688]: https://github.com/milo-os/milo/issues/688

<!-- External references -->
[gcp-essential-contacts]: https://cloud.google.com/resource-manager/docs/managing-notification-contacts
[otel-metrics]: https://opentelemetry.io/docs/specs/otel/metrics/
