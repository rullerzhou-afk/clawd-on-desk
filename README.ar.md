<p align="center">
  <img src="assets/icon.png" width="128" alt="Clawd">
</p>

<div align="center">
  <h1>Clawd on Desk</h1>
  <p><b>حيوان أليف بالبكسل على سطح المكتب، يتفاعل في الوقت الفعلي مع وكيل البرمجة بالذكاء الاصطناعي الذي تستخدمه.</b></p>
  <p><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.zh-TW.md">繁體中文</a> · <a href="README.ko-KR.md">한국어</a> · <a href="README.ja-JP.md">日本語</a> · <a href="README.es.md">Español</a> · <a href="README.pt-BR.md">Português (Brasil)</a> · العربية</p>
  <a href="https://github.com/rullerzhou-afk/clawd-on-desk/stargazers"><img src="https://img.shields.io/github/stars/rullerzhou-afk/clawd-on-desk?style=flat-square" alt="Stars"></a>
  <a href="https://github.com/rullerzhou-afk/clawd-on-desk/releases"><img src="https://img.shields.io/github/v/release/rullerzhou-afk/clawd-on-desk?label=version&style=flat-square" alt="Version"></a>
  <img src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square" alt="Platform">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="License"></a>
  <a href="https://github.com/hesreallyhim/awesome-claude-code"><img src="https://awesome.re/mentioned-badge-flat.svg" alt="Mentioned in Awesome Claude Code"></a>
  <a href="https://discord.gg/VQsQZbZCPx"><img src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=flat-square&amp;logo=discord&amp;logoColor=white" alt="Discord"></a>
</div>

<p align="center">
  <img src="assets/hero.gif" alt="Clawd on Desk، حيوان أليف بالبكسل على سطح المكتب يتفاعل في الوقت الفعلي مع وكيل البرمجة بالذكاء الاصطناعي الذي تستخدمه. عرض متحرك: يتنقل السلطعون بين النوم، والتفكير بينما يقرأ النموذج قاعدة الكود، والكتابة أثناء تشغيل أدوات التعديل و bash، والرقص مع وكيل فرعي واحد، والتلاعب بالكرات عند تشغيل عدة وكلاء فرعيين، وإظهار فقاعة صلاحية، والاحتفال عند اكتمال 14 ملفًا و312 اختبارًا. يعمل مع Claude Code و Codex و Cursor و Copilot و Gemini و Antigravity و Qwen و CodeWhale و Pi و OMP و OpenClaw وغيرها.">
</p>

ابدأ مهمة طويلة وابتعد، ثم عد عندما يخبرك السلطعون بأنها انتهت. يفكر Clawd أثناء كتابتك للموجّه (prompt)، ويكتب أثناء تشغيل الأدوات، ويتلاعب بالكرات عندما يتراكم الوكلاء الفرعيون، ويُظهر بطاقة عندما تحتاج أداة إلى موافقتك، ويغفو عندما تبتعد.

## الميزات

- **حالة الوكيل (agent) مباشرةً**: 12 حالة متحركة تحرّكها خطافات الوكيل (hooks) وسجلاته، مع تتبع العينين، وتسلسل للنوم، وتفاعلات مع النقرات، ووضع مصغّر يطل من حافة الشاشة
- **يعمل مع أدواتك**: Claude Code و Codex و Copilot و Gemini و Cursor و opencode و Kiro و Qwen وأكثر من 20 أداة أخرى، وتُتتبَّع كل جلسة جنبًا إلى جنب
- **فقاعات الصلاحيات**: اسمح بطلبات الأدوات أو ارفضها من بطاقة عائمة أو باختصار لوحة مفاتيح عام، أو انتقل إلى الموافقة التلقائية
- **الجلسات في لمحة**: شاشة معلومات (HUD) بجانب الحيوان الأليف، ولوحة تحكم تعرض كل جلسة نشطة مع انتقال بنقرة واحدة إلى طرفيتها (terminal)، وحلقات الحصة، وملخص (recap) محلي خاص
- **بعيدًا عن مكتبك**: وافق من Telegram أو Feishu/Lark، أو تلقَّ إشعارات Slack، أو تابع الجلسات على هاتفك عبر تطبيق الويب التقدمي للجوال (PWA) للقراءة فقط
- **خصّصه على ذوقك**: Clawd و Calico و Cloudling مضمَّنة، وسمات رسمية للتنزيل، واستيراد Codex Pet، أو سمة من تصميمك
- **يعمل حيث تبرمج**: Windows (x64 و ARM64) و macOS و Linux، إضافةً إلى Remote SSH و WSL، مع واجهة بسبع لغات

كل ميزة بالتفصيل: **[docs/guides/features.md](docs/guides/features.md)**

## البدء السريع

نزّل من **[GitHub Releases](https://github.com/rullerzhou-afk/clawd-on-desk/releases/latest)** أحدث برنامج تثبيت:

| المنصة | التنزيل |
|---|---|
| Windows | `Clawd-on-Desk-Setup-<version>-x64.exe` أو &lrm;`-arm64.exe` |
| macOS | &lrm;`.dmg`، أو `brew install --cask clawd-on-desk` |
| Linux | &lrm;`.AppImage` (مع التحديث من داخل التطبيق)، أو &lrm;`.deb` مع [إعداد APT / الانتقال إليه](docs/guides/apt-setup.md) (ويعمل Homebrew على x86_64 أيضًا) |

شغّل Clawd ويبدأ التفاعل فورًا: يُربط Claude Code و Codex عند أول تشغيل. أما كل وكيل آخر ففي **Settings → AI Coding Tools** على بُعد نقرة واحدة.

<details>
<summary><strong>التشغيل من الكود المصدري</strong></summary>
<br/>

لا يلزم هذا إلا للمساهمة، أو لاختبار كود لم يُصدَر بعد، أو لتصحيح أخطاء التكاملات. يؤدي التثبيت من الكود المصدري إلى تنزيل Electron وأدوات البناء، فيصبح مجلد `node_modules` كبيرًا.

```bash
# Clone the repo
git clone https://github.com/rullerzhou-afk/clawd-on-desk.git
cd clawd-on-desk

# Install dependencies
npm install

# Start Clawd (auto-registers Claude Code and Codex hooks on launch)
npm start
```

المتطلبات المسبقة و Remote SSH و WSL وملاحظات macOS / Linux: **[دليل الإعداد](docs/guides/setup-guide.md)**

</details>

## الوكلاء المدعومون

> **Claude Code** · **Codex CLI** · **Copilot CLI** · **Gemini CLI** · **Antigravity CLI (agy)** · **Cursor Agent** · **CodeBuddy** · **WorkBuddy** · **Grok Build** · **Kiro CLI** · **KiroCrew** · **Kiro IDE** · **Kimi Code CLI (Kimi-CLI)** · **Qwen Code** · **ZCode** · **CodeWhale** · **opencode** · **MiMo Code** · **Pi** · **OMP** · **OpenClaw** · **Hermes Agent** · **Qoder** · **QoderWork** · **QwenWork (千问办公)** · **Reasonix CLI** · **DeepSeek Harness** · **TraeCode (Trae CN)** · **MiniMax Code**

يجري إعداد Claude Code و Codex CLI عند أول تشغيل؛ ثبّت أي تكامل آخر من **Settings → AI Coding Tools** ويُبقيه Clawd متزامنًا. ويمكن للأدوات المحلية الأخرى إرسال حالتها عبر نقطة النهاية (endpoint) الخاصة بـ[الوكيل المخصص عبر HTTP](docs/guides/custom-agent-http.md). تفاصيل كل وكيل في **[الوكلاء المدعومون](docs/guides/supported-agents.md)**، أما الفجوات مثل الوكلاء الذين لا تتوفر لهم فقاعات صلاحيات فمذكورة في **[القيود المعروفة](docs/guides/known-limitations.md)**.

## السمات

<table>
  <tr>
    <td align="center"><img src="assets/gif/clawd-idle.gif" width="100"><br><sub>خامل</sub></td>
    <td align="center"><img src="assets/gif/clawd-thinking.gif" width="100"><br><sub>فقاعة تفكير</sub></td>
    <td align="center"><img src="assets/gif/clawd-typing.gif" width="100"><br><sub>يكتب</sub></td>
    <td align="center"><img src="assets/gif/clawd-building.gif" width="100"><br><sub>يبني</sub></td>
    <td align="center"><img src="assets/gif/clawd-headphones-groove.gif" width="100"><br><sub>وكيل فرعي واحد</sub></td>
    <td align="center"><img src="assets/gif/clawd-juggling.gif" width="100"><br><sub>وكيلان فرعيان أو أكثر</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/gif/calico-idle.gif" width="80"><br><sub>Calico خامل</sub></td>
    <td align="center"><img src="assets/gif/calico-thinking.gif" width="80"><br><sub>Calico يفكر</sub></td>
    <td align="center"><img src="assets/gif/calico-typing.gif" width="80"><br><sub>Calico يكتب</sub></td>
    <td align="center"><img src="assets/gif/calico-building.gif" width="80"><br><sub>Calico يبني</sub></td>
    <td align="center"><img src="assets/gif/calico-juggling.gif" width="80"><br><sub>Calico يتلاعب بالكرات</sub></td>
    <td align="center"><img src="assets/gif/calico-conducting.gif" width="80"><br><sub>Calico يقود الأوركسترا</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="assets/gif/cloudling-idle.gif" width="120"><br><sub>Cloudling خامل</sub></td>
    <td align="center"><img src="assets/gif/cloudling-thinking.gif" width="120"><br><sub>Cloudling يفكر</sub></td>
    <td align="center"><img src="assets/gif/cloudling-typing.gif" width="120"><br><sub>Cloudling يكتب</sub></td>
    <td align="center"><img src="assets/gif/cloudling-building.gif" width="120"><br><sub>Cloudling يبني</sub></td>
    <td align="center"><img src="assets/gif/cloudling-juggling.gif" width="120"><br><sub>Cloudling يتلاعب بالكرات</sub></td>
    <td align="center"><img src="assets/gif/cloudling-conducting.gif" width="120"><br><sub>Cloudling يقود الأوركسترا</sub></td>
  </tr>
</table>

يأتي Clawd مع **Clawd** (سلطعون بالبكسل) و **Calico** (三花猫) و **Cloudling** (云宝). أما **Hash Sage** (哈希仙人) و **Whale-chan** (鲸鱼娘) فسمتان رسميتان اختياريتان في **Settings → Theme**، حيث يمكنك أيضًا استيراد ملف zip لـ Codex Pet. ولرسم سمتك بنفسك، شغّل `npm run create-theme -- my-theme` واتبع **[دليل إنشاء السمات](docs/guides/guide-theme-creation.md)**. وللاطلاع على الحدث الذي يشغّل كل رسم متحرك: [ربط الحالات](docs/guides/state-mapping.md).

أداة من المجتمع: تحوّل [Live2Pet](https://github.com/receyuki/live2pet) من &lrm;@receyuki نماذج Live2D إلى سمات Clawd.

## الأدلة

| الدليل | ما يغطيه |
|---|---|
| [الميزات](docs/guides/features.md) | كل ميزة بالتفصيل |
| [دليل الإعداد](docs/guides/setup-guide.md) | البناء من الكود المصدري، وإعداد الوكلاء، وملاحظات Windows / macOS / Linux |
| [التعامل مع الصلاحيات](docs/guides/setup-guide.md#permission-handling-automation) | السؤال في كل مرة، أو الأسئلة التي تُطرح عليك فقط، أو الموافقة التلقائية |
| [Remote SSH](docs/guides/guide-remote-ssh.md) | الحالة وفقاعات الصلاحيات من الوكلاء على خادم بعيد |
| [Codex + WSL](docs/guides/codex-wsl-clarification.md) | ما يدعمه Clawd لـ Codex داخل WSL |
| [الموافقة عن بُعد](docs/guides/telegram-approval.md) | Telegram، إضافةً إلى [Feishu / Lark](docs/guides/feishu-lark-remote-approval.md) و[إشعارات Slack](docs/guides/slack-notifications.md) |
| [الملخص (Recap)](docs/guides/recap.md) | مراجعة محلية خاصة للنشاط |
| [الوكلاء المخصصون عبر HTTP](docs/guides/custom-agent-http.md) | اربط أداة لا يتكامل معها Clawd بعد |
| [القيود المعروفة](docs/guides/known-limitations.md) | فجوات الميزات لكل وكيل |
| [إنشاء السمات](docs/guides/guide-theme-creation.md) | ابنِ سمتك الخاصة وتحقق منها |
| [المساهمة بالسمات](docs/guides/contributing-themes.md) | الإرسال، والتراخيص، ومراجعة الفهرس، والتحديثات |

## المجتمع

انضم إلى [مجتمعنا على Discord](https://discord.gg/VQsQZbZCPx) لتحصل على المساعدة، أو تشارك السمات وترتيبات سطح المكتب، أو تناقش الأفكار. الإنجليزية والصينية مرحَّب بهما. يُرجى الإبلاغ عن الأخطاء عبر [GitHub Issues](https://github.com/rullerzhou-afk/clawd-on-desk/issues) لنتمكن من تتبعها.

<table>
  <tr>
    <th align="center">الحساب الرسمي على WeChat</th>
    <th align="center">مجموعة WeChat</th>
  </tr>
  <tr>
    <td align="center" valign="top"><img src="assets/readme/wechat-official-account.jpg" width="200" height="200" alt="رمز QR للحساب الرسمي على WeChat 鹿鹿的学习笔记"><br><b>鹿鹿的学习笔记</b><br>امسح الرمز للمتابعة على WeChat</td>
    <td align="center" valign="top"><img src="assets/readme/wechat-group-contact.png" width="200" height="200" alt="رمز QR للتواصل عبر WeChat للحصول على دعوة إلى المجموعة"><br><b>انضم إلى مجموعة WeChat</b><br>امسح الرمز لإضافة 云宝.bot على WeChat<br>بعد قبول طلب الصداقة،<br>سندعوك إلى المجموعة</td>
  </tr>
</table>

## المساهمة

مشروع Clawd on Desk يقوده المجتمع. نرحب بتقارير الأخطاء وأفكار الميزات وطلبات السحب (pull requests) جميعًا — افتح [مشكلة (issue)](https://github.com/rullerzhou-afk/clawd-on-desk/issues) للنقاش، أو أرسل طلب سحب مباشرةً. راجع [CONTRIBUTING.md](CONTRIBUTING.md) لمعرفة كيفية التشغيل من الكود المصدري، وإضافة ترجمة، وإضافة تكامل مع وكيل جديد.

### القائمون على المشروع

<p align="center">
  <img src="assets/readme/maintainers.svg" width="660" alt="القائمون على المشروع: &lrm;@rullerzhou-afk (المنشئ)، و &lrm;@YOIMIYA66، و &lrm;@Bynlk (الجوال / PWA)">
</p>

### المساهمون

الشكر لكل من ساعد في جعل Clawd أفضل:

<a href="https://github.com/rullerzhou-afk/clawd-on-desk/graphs/contributors">
  <img src="assets/readme/contributors.svg" width="900" alt="المساهمون في Clawd on Desk">
</a>

## شكر وتقدير

- مرجع فن البكسل الخاص بـ Clawd مأخوذ من [clawd-tank](https://github.com/marciogranzotto/clawd-tank) بواسطة &lrm;[@marciogranzotto](https://github.com/marciogranzotto)
- نُشر في مجتمع [LINUX DO](https://linux.do/)

## الترخيص

الكود المصدري مرخَّص بموجب [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0).

**الأعمال الفنية وموارد السمات المضمَّنة (بما فيها `assets/`&lrm; و `themes/*/assets/`&lrm;) لا يشملها ترخيص AGPL-3.0.** جميع الحقوق محفوظة لأصحاب حقوق النشر كلٌّ فيما يخصه. راجع [assets/LICENSE](assets/LICENSE) والإشعارات أدناه للتفاصيل.

- شخصية **Clawd** ملك لشركة [Anthropic](https://www.anthropic.com). هذا مشروع غير رسمي يصنعه المعجبون، وهو غير تابع لـ Anthropic ولا معتمد منها.
- الأعمال الفنية الخاصة بـ **القطة Calico (三花猫)** من إنتاج 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)). جميع الحقوق محفوظة.
- الأعمال الفنية الخاصة بـ **Cloudling (云宝)** من إنتاج 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)). جميع الحقوق محفوظة. يتضمن التوجه البصري لـ Cloudling تحية لشعار OpenAI Codex؛ وتظل علامات Codex/OpenAI ملكًا لشركة OpenAI، وهذا المشروع غير تابع لـ OpenAI ولا معتمد منها.
- تُوزَّع **Hash Sage (哈希仙人)** سمةً رسميةً اختيارية من المستودع (repository) [`rullerzhou-afk/clawd-themes`](https://github.com/rullerzhou-afk/clawd-themes). حقوق نشر أعمالها الفنية لـ 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk))؛ راجع حزمة السمة لمعرفة ترخيصها وبيانات نسب العمل الكاملة إلى أصحابه. ولا يشملها ترخيص الكود المصدري AGPL-3.0 الخاص بهذا المشروع.
- تُوزَّع **Whale-chan (鲸鱼娘)** سمةً رسميةً اختيارية من المستودع [`rullerzhou-afk/clawd-themes`](https://github.com/rullerzhou-afk/clawd-themes). تظل الحقوق في التصميم الأصلي للشخصية وعالمها القصصي والمواد المصدرية لدى مبدعيها؛ وتنسب السمة الفضل إلى ZipZipPipe و 上善无形 كما وردا في [Neko3000/deepseek-whalechan](https://github.com/Neko3000/deepseek-whalechan). أما الرسوم المتحركة والمؤثرات الجديدة من إنتاج 鹿鹿 ([@rullerzhou-afk](https://github.com/rullerzhou-afk)) فمرخَّصة بموجب CC BY-NC-SA 4.0؛ راجع حزمة السمة للاطلاع على الشروط الكاملة. وهي عمل معجبين غير رسمي وغير تجاري، وغير تابع لـ DeepSeek ولا معتمد منها، ولا يشملها ترخيص الكود المصدري AGPL-3.0 الخاص بهذا المشروع.
- **مساهمات الأطراف الثالثة**: حقوق النشر محفوظة للفنانين أصحابها.

**لا عملات رقمية مشفرة.** لا يملك هذا المشروع أي رمز (token) أو عملة (coin) أو NFT أو توزيع مجاني (airdrop)، وهو غير تابع لأي مشروع عملات رقمية مشفرة.
