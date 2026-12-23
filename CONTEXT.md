# Raaqeb

Raaqeb (راقب, "keep watch over") is a self-hosted, single-tenant monitoring and status page tool. This glossary holds only the words that collide here: a word with two meanings in play, or one a competent reader would take the wrong way. Every other word is either the industry's own (rate limit, cache, session, webhook, tag) or a private one of the code, explained where the code defines it (the head table, the change counter, a page pass). The ADRs and the website docs say how a feature works.

An entry is added when two meanings have been mixed up, and says in a line or two which is which. Entries are alphabetical within a section.

## Install and people

**Agent's key**:
Arabic: مفتاح المساعد
An API key made for an AI agent, which may do less than its role allows. Some tools call a probe an agent; here a probe is never one.

**API key**:
Arabic: مفتاح الواجهة البرمجية
An operator's own key for the management API. The metrics token and a probe's token are other secrets, belonging to no operator.

**Install**:
Arabic: تثبيت
One running Raaqeb serving one organization, which owns everything in it. Not the act of installing, and never an instance or a tenant.

**Install key**:
Arabic: مفتاح راقب
The secret that encrypts stored credentials. Better Auth's secret is a different value.

**Management API**:
Arabic: الواجهة البرمجية للإدارة
The JSON API under `/api/v1/` that an API key opens. The status pages' public read endpoints are an API too, so "the API" alone is unclear.

**Onboarding**:
Arabic: مرحلة الإعداد
The state of an install before any operator account exists. The getting-started checklist comes after it, and the setup check (تهيئة راقب) is a settings page that compares what the server sees with what is configured.

**One-time code**:
Arabic: رمز مؤقت
The short-lived code emailed for the second step of sign-in. An authenticator app's codes and the backup codes are not one-time codes, and password recovery uses a reset link.

**Operator**:
Arabic: مشغّل
A signed-in human who manages the install, whatever their role. A "user" could be a visitor.

**Subscriber**:
Arabic: مشترك
A visitor who confirmed that they want a status page's notifications, by email or webhook. Someone reading its Atom feed is not one: a feed has no record.

**Visitor**:
Arabic: زائر
Anyone viewing a status page without signing in.

## Monitoring

**Alert**:
Arabic: تنبيه (تنبيه من أداة خارجية where the sentence could mean Raaqeb's own)
What an outside alerting tool (Axiom, Alertmanager, Grafana) tells an external alert monitor of, open until the tool's call or an operator closes it. A message Raaqeb sends is an operator notification.

**Capture**:
Arabic: الاستجابة المحفوظة
The response headers and the start of the body kept with a check (ADR-0004), never what the check sent. The failure detail is a different record.

**Check**:
Arabic: فحص
One scheduled run of a monitor with one result. An attempt is one try inside a check, a probe is a process, and the thing configured is a monitor.

**Confirmation count**:
Arabic: عدد المواقع المؤكِّدة
How many of a monitor's locations must see it down (ADR-0012). It counts locations, not retries and not checks in a row.

**Day**:
Arabic: يوم
In stored history always a UTC day. The time zone and the calendar change how a timestamp reads, never which day a check belongs to.

**Degraded**:
Arabic: متعثّر
A check that succeeded but took longer than the monitor's threshold. It is not down, and it costs no uptime.

**Dependency**:
Arabic: اعتماد (تعتمد على)
One monitor naming another it stands behind, its parent, whose known outage holds its notifications. A link ties a monitor to a component, and a package Raaqeb installs is the other dependency.

**Downtime**:
Arabic: زمن التعطّل
The time a monitor spent in outages inside a window, counted only where that time is observed time, read from outage records and never from check counts. A maintenance window is not downtime.

**External alert monitor**:
Arabic: مراقبة تنبيه خارجي
A monitor whose state an outside alerting tool sets by calling its URL; the API's check type value for it is `webhook`. Silence is never late for it, as it is for a heartbeat monitor, and a webhook channel is the other direction.

**Failure detail**:
Arabic: تفاصيل الفشل
What is kept beside a down check: the failed assertion, the reason's values and the raw error text. The reason is the code; this is the evidence.

**Group**:
Arabic: مجموعة
A folder of monitors in the admin area. A component group (مجموعة المكوّنات) is a folder of components on a status page.

**Heartbeat**:
Arabic: نبضة
One incoming call from the operator's job to a heartbeat monitor's URL. Raaqeb's own outgoing run is a check, never a ping or a beat. The call that says the job started is not one.

**Location**:
Arabic: موقع الفحص (الجمع: مواقع الفحص); موقع in a list of them
A place a monitor is checked from: the main location (الرئيسي), which is the install itself, or a probe. Never a web site.

**Managed monitor**:
Arabic: مراقبة يديرها ملف
A monitor that a file of monitors holds, changed only by applying the file until an operator releases it. A setting fixed by an environment variable is a boot setting instead.

**Monitor**:
Arabic: مراقبة (الجمع: مراقبات)
One thing Raaqeb watches, as configured. Its runs are checks, and what a status page shows for it is a component.

**Observed time**:
Arabic: وقت مرصود
The part of a window in which there were checks to judge a monitor by. Maintenance, pauses and gaps are no data, not observed time and not downtime (ADR-0005).

**Outage**:
Arabic: انقطاع
The recorded span of one monitor being down, opened and closed by its checks. An incident is what a human writes about a problem.

**Outgoing heartbeat**:
Arabic: نبضة صادرة
The call Raaqeb itself makes each minute while its checks are recorded, so another service notices when it stops. A heartbeat is the call that comes in.

**Paused**:
Arabic: مُعلَّق
A monitor that runs no checks until it is resumed. An operator account that cannot sign in is deactivated, an unpublished page is not shown, and withheld notifications are a notification hold.

**Probe**:
Arabic: مسبار (الجمع: مسابير)
A Raaqeb process run elsewhere that checks monitors for the install (ADR-0012). Not a check, and not a check type.

**Reason**:
Arabic: سبب, in the notification line and the checks table alike
The code from a fixed list saying why a check ended as it did, passes included, with its values and never free text (ADR-0004).

**Sealed day**:
Arabic: يوم مغلف
A closed day of one monitor's checks packed into one row (ADR-0005). "Chunk" is the packed blob in code, never in copy.

**Success rules**:
Arabic: معايير النجاح
The assertions an HTTP check must all pass to be up. "Response time under N" is one of them and fails the check; the degraded threshold is a separate field and never does.

**Trouble**:
Arabic: فترة التعطّل
What one down notification and one recovered notification speak for: an announced outage and every one that opens before enough good checks in a row, which hold its `announcedAt`. With thresholds of one it is a single outage.

**Uptime**:
Arabic: نسبة التوفّر
One minus downtime over observed time, a percentage and never a length of time. A component's uptime also counts the time incidents held it down.

## Notifications

**Case**:
Arabic: بلاغ
What Raaqeb opens in an on-call tool or an issue tracker for one monitor's problem, and closes when it ends. An alert is what an outside tool tells Raaqeb of; an incident is a status page's record.

**Monitor event**:
Arabic: حدث المراقبة
Something a monitor reports, such as down, recovered or certificate expiring. An audit entry is what an operator did.

**Notification hold**:
Arabic: إيقاف الإشعارات
The state an import may leave the install in, where it notifies nobody until someone ends it. It belongs to the install; a pause belongs to a monitor.

**Operator notification**:
Arabic: إشعار المشغّل; one about a problem (down, still down, degraded started, certificate expiring, domain expiring) is a تنبيه
A message a monitor event sends to the team's notification channels.

**Subscriber notification**:
Arabic: إشعار المشترك
A message about an incident or maintenance sent to a status page's subscribers. A monitor event never sends one.

## Status page

**Component**:
Arabic: مكوّن
Something the install reports on to visitors, with a status level, fed by monitors, incidents and maintenance. Not a monitor, and not a React component.

**Impact level**:
Arabic: مستوى التأثير. Levels: بلا تأثير، طفيف، كبير، حرج.
How bad an incident is for visitors. A component has a status level instead, and the page banner follows that.

**Incident**:
Arabic: حادثة. Stages: قيد التحرّي، تم تحديد السبب، قيد المتابعة، تم الحل.
A human-written record of a problem, shown on status pages and never created automatically. The span a monitor was down is an outage.

**Link** (monitor to component):
Arabic: ارتباط
The relationship that lets a monitor drive a component's status. A hyperlink is رابط.

**Cover** (of a maintenance window):
Arabic: ما شمله وقت الصيانة
The monitors a window covered and when each was, as they were linked while it ran. Kept with the days it explains, even once the window is gone.

**Maintenance series**:
Arabic: وقت صيانة متكرر. Its recurrence: التكرار (أسبوعيًا، شهريًا).
The rule that repeats a maintenance window; code says "series" alone. Each window it makes is an occurrence (موعد), and "schedule" is a monitor's.

**Maintenance window**:
Arabic: وقت الصيانة. Stages: مُجدوَل، جارٍ، مكتمل.
One planned period, single or an occurrence of a series. Its time is no data, not downtime and not an incident.

**Memo**:
Arabic: مستذكَر
The in-process cache of every response that is the same for everyone, valid until the change counter moves (ADR-0006). Not `React.memo`, and not the browser's or a proxy's cache.

**Private page**:
Arabic: صفحة خاصة
A published status page that only some may open, by its page access (الوصول). An unpublished page is one no visitor can open at all.

**Status level**:
Arabic: مستوى الحالة. Levels: يعمل، قيد الصيانة، متعثّر، انقطاع جزئي، انقطاع كلي.
One of the five states of a component or a page. A monitor is up, degraded or down instead.

**View**:
Arabic: واجهة عرض
One thing a visitor can open on a status page: the overview, a month of history, an incident, a maintenance window. "Page" is the status page itself.

## Product

**Boot setting**:
Arabic: إعداد التشغيل
A value read from the environment or `config.json` before the database opens, never edited in the admin area. Every other one is a setting (إعداد), stored in the database.

**Credentials**:
Arabic: بيانات المصادقة
What Raaqeb encrypts with the install key so that it can sign in somewhere. Every request header of a monitor counts as one. What it only compares, such as a token, is hashed.

**Database backend**:
Arabic: نوع قاعدة البيانات
Where Raaqeb keeps its own data, SQLite or Postgres. A database monitor checks somebody else's.

**Export**:
Arabic: تصدير
The file that moves an install's configuration and history to another install. A backup is a copy of the database itself.

**Outbound proxy**:
Arabic: الوكيل الصادر
The proxy Raaqeb's own requests leave through. The reverse proxy in front of an install is the other direction, and the trusted proxies setting is about that one.

**Public address**:
Arabic: عنوان عام
The URL at which visitors and operators reach the install, as a setting. A custom domain belongs to one status page.

## Language

**Content**:
Arabic: محتوى
What an operator writes for visitors, one text per locale. The interface's own words are copy, in the message catalog.

**Locale**:
Arabic: لغة
Arabic or English: the words and the reading direction only. Digits, calendar, clock and time zone are settings of their own. The install, each operator, status page, channel and subscription has a language of its own: an operator, a page and a channel start from the install's, and a subscription takes the language of the address it was made at.
