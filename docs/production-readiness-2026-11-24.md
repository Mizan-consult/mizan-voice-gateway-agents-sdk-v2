# مراجعة جاهزية ميزان كونسلت

**تاريخ المراجعة:** 24 نوفمبر 2026 بتوقيت القاهرة  
**الإصدار الحي المفحوص:** Cloudflare Worker `mizan-voice-gateway`، النسخة `f1889655-3dcc-497b-8b07-80ead9e982ca`  
**التسليم:** فرع `fix/voice-latency-navigation` في [طلب الدمج #51][pr]. خطة Hermes بالأسفل في انتظار اعتماد صاحب المنصة.

## الأعطال المثبتة

| المسار | ما أثبته الفحص | التغيير في طلب الدمج |
| --- | --- | --- |
| تشغيل الفريق والمهام المعتمدة | إعداد الإنتاج الحالي لا يفعّل `COMPANY_OPERATIONS` أو يربط منفّذات `COMPANY_THINK` و`COMPANY_PI` و`COMPANY_CODE`. ولم نجد جداول `company_*` في D1 المربوطة بالـ Worker. بالتالي تعذّر استخراج سجل مهام معتمدة وفاشلة من قاعدة الإنتاج الحالية. [بوابة الإدارة][company-route] [إعداد المعاينة المنفصلة][staging] | عند غياب منفّذ للمرحلة التالية تظل الموافقة مسجلة، وتُنشأ المهمة التالية مرة واحدة بحالة «متوقفة لحين التهيئة». الاستئناف يدوي لنفس المهمة بعد توفر المنفّذ. أسباب الفشل محددة في السجل والواجهة، من دون رسالة المزود الخام. ترقية `migration-010.sql` تضيف سبب الفشل بعد `009` في بيئة تشغيل الفريق. |
| إرسال منشور بعد اعتماده | عند انقطاع الاتصال مع Meta، يحتمل أن يكون المنشور وصل رغم فشل الرد. مسار النشر الموجود ينتقل إلى `check_delivery`. [المنطق الأصلي][company-publish] | تعرض الواجهة حالة التسليم فور الخطأ بعد تحديث الحالة، وتختفي إعادة النشر من الواجهة. اختبار محلي يثبت أن تكرار الطلب بعد نتيجة غير مؤكدة لا يرسل منشورًا ثانيًا. |
| Google TTS | آخر سبعة أيام سجلت 4 تحذيرات قبل الصوت: 3 مهلات لبدء الصوت وطلب واحد `429`. عينة القياس السابقة تضم 16 استجابة ناجحة من Flash-Lite بمتوسط 441 مللي ثانية إلى أول صوت من طلب TTS، وأقصى 550 مللي ثانية. | حد الانتظار قبل البديل ثانيتان، والبديل Gemini 3.8 Flash. إعداد الإنتاج في الفرع يستبعد ElevenLabs من البث ومن التوليد الكامل اعتبارًا من إفادة صاحب المنصة عن المستحقات. اختبار الإيقاف يلغي بث المزود عند مقاطعة المتصل. |
| الحجز وZoho | استعلامات قراءة فقط أعادت صفر عمليات في `booking_operations` و`zoho_exports` وصفر إعدادات تكامل Zoho. هذه نتيجة سجل الجداول، وصلاحية المزود الفعلية تحتاج اختبار بيئة معزولة. | اختبارات الإصدار تغطي الحجز المؤكد، عزل المنشآت، منع تكرار الإرسال، وحالات التسليم غير المؤكد ببيانات اختبار. |
| Cloudflare Preview | تشغيل `npx wrangler preview` يتوقف عند غياب كتلة `[previews]`. السبب نفسه في الطلب السابق. حساب المعاينة يحتاج إعداد روابط وموارد مستقلة. [سجل المعاينة][cf-preview] [تكوين الموارد][cf-resources] | تحقّق البناء بإعداد الإنتاج محليًا عبر `wrangler deploy --dry-run`. تظل المعاينة الحية خطوة تشغيلية مستقلة. |
| PocketClaw في المرفق | السطران 2198–2199 يسجلان `HTTP 401`، والأسطر 2283–2289 تسجل توقف نموذج قديم في تجربة منفصلة. السجل يخص عميل PocketClaw. تطبيق ميزان يستخدم ربط `AI` داخل الـ Worker. | يلزم تدوير مفتاح Cloudflare الذي ظهر نصه في المرفق، والتأكد من صلاحيات المفتاح البديل في PocketClaw. جرى فحص موارد ميزان عبر الاتصال المعتمد في الجلسة. |

استُخدمت استعلامات قراءة على Cloudflare واختبارات محاكاة للحجز والنشر وتشغيل المهام. ظهر `AUDIO_BUCKET` كنوع اختياري في الكود، بينما نسخة الـ Worker الحية المفحوصة بلا ربط R2 لهذا المسار. [تعريف الربط][audio-bucket]

## الواجهة والوظائف الأساسية

- صفحات الإدارة والمنشأة تستخدم لوحة ظاهرة واحدة. تم إصلاح وسم HTML الذي كان يخرج لوحات المنشأة من التخطيط الرئيسي، وفُحص مسار التنقل على Chromium.
- شاشة تشغيل الفريق ترتب المهام التي تحتاج مراجعة أولًا، وتوضح الأدوار التي تحتاج تهيئة، وتترك زر التحديث متاحًا عند تعطل الواجهة الخلفية. تحتفظ بحقل المطلوب أثناء التحديث والخطأ داخل المنشأة نفسها، وتفرغه عند الانتقال إلى منشأة أخرى.
- نجح `npm run release:gate` واختبارا Chromium للبوابة وتشغيل الفريق، ونجح بناء إعداد الإنتاج عبر `wrangler deploy --dry-run`. اختبار الصوت المحلي يغطي فتح الميكروفون وإغلاقه، انقطاع الصوت ومعاودة الاستماع، وعدم تسرب صوت المساعد للـ STT بين حزم التشغيل. خدمة Uvicorn الاختيارية لـ Chirp 3 HD مجرّبة محليًا ببديل gRPC تجريبي.
- بعد توفير Preview معزولة، تجربة القبول الحية المقترحة تشمل مكالمة مصرية من الموبايل باللهجة المصرية، قياس نهاية كلام المتصل إلى أول صوت مسموع، إنهاء المكالمة والتأكد من تحرير السعة، ثم مسودة تشغيل واعتمادها والتحقق من مخرج التنفيذ. قياس جودة اللهجة وتوقيت الصوت بعد النشر لا يزال مطلوبًا.
- تحسين الواجهة التالي بعد هذا التسليم هو إظهار حالة كل خدمة بحسب تكاملاتها الفعلية من أول شاشة. مثلًا تعرض لوحة المنشأة اختبار الاتصال، حالة الميكروفون، ونتيجة الحجز المؤكد أو المعلق، مع توضيح ميزة الاستضافة الخاصة من صفحة الخدمة. يستفاد من الحالات والبيانات الموجودة في API الحالية.

## Hermes ومراجع الاقتباس

راجعت المرفق في قسم «شرح ملفات هيرمز الثمانية» من السطر 37 إلى 318، وطابقت أسماء الوظائف والأسطر مع [مستودع Hermes عند الالتزام `4c84e78`][hermes]. المقصود اقتباس أسلوب التنفيذ وإعادة كتابته داخل ميزان باستخدام TypeScript وD1 وQueues.

| المرجع الدقيق | ما تم رصده | تطبيقه المقترح في ميزان |
| --- | --- | --- |
| [`agent/learn_prompt.py:137`][hermes-source], [`:148`][hermes-learn], [`:184`][hermes-update] | يحوّل الطلب إلى معرفة قابلة للمراجعة، ويبحث عن مهارة مرتبطة قبل الإنشاء. | درس قصير قابل للتقييم من فئة مسموحة. البحث عن نفس الدرس داخل المنشأة قبل إضافة مرشح جديد. سؤال العميل ليس مصدرًا معتمدًا لحقيقة نشاط أو سياسة. |
| [`agent/learning_graph.py:143`][hermes-hash], [`:207`][hermes-signal], [`:218`][hermes-graph] | بصمة للمحتوى وهوية مستقرة، مع إشارات منشأ أو استخدام قبل عرض المهارة. | بصمة لنسخة عربية مطبّعة مرتبطة بالمنشأة والفئة، وإشارات مستقلة للمصدر والمراجعة والاستعمال الفعلي. |
| [`agent/learning_mutations.py:85`][hermes-mutate], [`:168`][hermes-pin] | يعيد التحقق من العنصر أثناء الكتابة ويرفض المرجع القديم، ويحمي المهارات المثبتة. | موافقة أو رفض مشروط برقم النسخة داخل D1، مع سجل للمراجع والتغيير. قواعد الهوية والخصوصية وتأكيد الحجز تبقى ضمن سياسة الكود. |
| [`agent/memory_provider.py:197`][hermes-memory], [`:208`][hermes-memory-compress] | الاستخلاص له نقطة نهاية جلسة واضحة. الذاكرة قبل الضغط لها خطاف مستقل. | استخراج غير متزامن بعد إقفال المكالمة، من إشارات منقحة ومحدودة، بمفتاح يمنع تكرار نفس تقييم المكالمة. |
| [`agent/conversation_compression.py:1767`][hermes-evidence], [`:2831`][hermes-checkpoint], [`:3532`][hermes-commit] | يمنح التلخيص أدلة مباشرة ويضبط حدود الالتزام واستعادة المحاولات. | ربط الدليل بإصدار سياسة التقييم. إعادة تجهيز مهمة الاستخلاص من سجل موثوق عند الفشل، وإبقاء مسار الصوت مستقلًا عنها. |
| [`agent/insights.py:98`][hermes-insights], [`hermes_cli/subcommands/insights.py:8`][hermes-cli] | طبقة تجمع الإحصاءات وطبقة أخرى تعرضها على فترة محددة. | تقارير دورية عن الاقتراحات المقبولة والمرفوضة، أثرها على جودة المكالمة وزمن الصوت، وحالات التراجع. |
| [`agent/learning_graph_render.py:330`][hermes-render] | طبقة قراءة تعرض رحلة التعلم من حمولة جاهزة. | قائمة وتاريخ تغييرات بسيطان في لوحة الإدارة من سجلات D1. |

### ما هو موجود بالفعل في ميزان

- تقييم نهاية المكالمة موجود في [`src/agent.ts:1176`][mizan-close]، ويستخدم [`src/lib/conversation-manager/evaluator.ts:51`][mizan-eval] ويرصد الفجوات في [`src/lib/operations.ts:54`][mizan-gap]. عينة D1 تضم 60 سجل تقييم، وجدول `learnings` فارغ وقت المراجعة.
- مسار الكتابة الحالي يستطيع حفظ المرشح مباشرة بحالة نشطة إذا اجتاز قواعده، والقراءة الحالية تشمل نطاق `global`. عداد `applied_count` يزيد عند إعادة رصد النص، قبل أي قياس لاستعماله. البرومبت الفعلي يمرر `learnings: []`. [الحفظ][mizan-store] [القراءة][mizan-load] [البرومبت الفعلي][mizan-prompt]
- إرسال طابور إقفال المكالمة يسبق استخراج التعلم. فشل الإرسال يمكن أن ينهي هذا المسار قبل الاستخلاص. هذا سبب لاستخدام سجل أحداث موثوق ومستهلك قابل للتكرار في المرحلة الأولى. [منطق الإقفال][mizan-cleanup]

### مراحل التنفيذ للاعتماد

1. **جمع الإشارات في وضع المراقبة.** مدخل بعد انتهاء المكالمة يحمل معرف المنشأة والمكالمة وإصدار التقييم. تبدأ المرحلة في بيئة معزولة ببيانات اصطناعية، ثم تخضع أي تجربة على مكالمات حقيقية لموافقة المنشأة وسياسة الاحتفاظ المعتمدة. حفظ حدث موثوق في D1 وإشعار Queue قابل للتكرار، بحيث يلتقط المجدول الأحداث التي لم تُرسل. إعادة استخدام التقييم والحجب الحاليين. يسجل المُستهلِك مرشحات `pending` وبصمتها ودليلًا منقحًا محدودًا. قبول المرحلة يتطلب نجاح إعادة التسليم، منع تكرار المرشح، عزل منشأتين، وعدم زيادة زمن أول صوت من مسار الجمع.
2. **مراجعة وإصدارات.** لوحة خاصة بصلاحية مراجعة المنشأة لعرض سبب الاقتراح، الفئة، الدليل المنقح، والفرق عن النسخة الحالية. حالة `approved` تتطلب إجراء بشريًا ورقم نسخة صحيحًا. نسجل المراجع والتاريخ، ونقيس ترشيح الدرس واعتماده واستعماله بأعداد مستقلة. قبول المرحلة يتطلب منع الاعتماد عبر المنشآت، رفض النسخة القديمة، واختبار التراجع.
3. **تجربة حقن محدودة ثم تفعيل اختياري لكل منشأة.** استرجاع مجموعة قصيرة من الدروس المعتمدة للمنشأة عند بدء الجلسة ضمن سقف للعدد والحجم، وتجديدها بعد مراجعة نسخة جديدة. تمكينها أولًا على مكالمات تجريبية، مقارنة جودة اللهجة وصحة تأكيدات الحجز وزمن أول صوت بالنسخة السابقة، ثم تفعيل تدريجي بموافقة منفصلة. التراجع يعطّل الاسترجاع أو يعيد نسخة معتمدة سابقة.

**اعتماد مطلوب:** تنفيذ المرحلة الأولى فقط، بوضع مراقبة وعلى بيئة معزولة، ثم مراجعة النتائج قبل بدء المرحلة الثانية. التغييرات في #51 تخص جاهزية التشغيل والواجهة والصوت.

[pr]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/pull/51
[company-route]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/index.ts#L633-L642
[company-publish]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/lib/company.ts#L98-L111
[staging]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/wrangler.staging.example.toml
[cf-preview]: https://dash.cloudflare.com/1070f42f50aba614a00c682d2957befe/workers/services/view/mizan-voice-gateway/production/builds/c7e1009d-2fc8-49cc-bc8d-6b73da39cac0
[cf-resources]: https://developers.cloudflare.com/workers/previews/resources/
[audio-bucket]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/index.ts#L44
[mizan-close]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/agent.ts#L1171-L1182
[mizan-eval]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/lib/conversation-manager/evaluator.ts#L51
[mizan-gap]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/lib/operations.ts#L54
[mizan-store]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/lib/conversation-manager/db.ts#L181-L213
[mizan-load]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/lib/conversation-manager/db.ts#L90-L114
[mizan-prompt]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/agent.ts#L1094
[mizan-cleanup]: https://github.com/momenrezk783-cpu/mizan-voice-gateway-agents-sdk-v2/blob/3d1994702089821c544fad58f7cfb5f2002fafac/src/agent.ts#L1100-L1136
[hermes]: https://github.com/NousResearch/hermes-agent/tree/4c84e78629cf1cdfcb79bea3b39aa4a49003c829
[hermes-source]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learn_prompt.py#L137
[hermes-learn]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learn_prompt.py#L148
[hermes-update]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learn_prompt.py#L184
[hermes-hash]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learning_graph.py#L143
[hermes-signal]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learning_graph.py#L207
[hermes-graph]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learning_graph.py#L218
[hermes-mutate]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learning_mutations.py#L85
[hermes-pin]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learning_mutations.py#L168
[hermes-memory]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/memory_provider.py#L197
[hermes-memory-compress]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/memory_provider.py#L208
[hermes-evidence]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/conversation_compression.py#L1767
[hermes-checkpoint]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/conversation_compression.py#L2831
[hermes-commit]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/conversation_compression.py#L3532
[hermes-insights]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/insights.py#L98
[hermes-cli]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/hermes_cli/subcommands/insights.py#L8
[hermes-render]: https://github.com/NousResearch/hermes-agent/blob/4c84e78629cf1cdfcb79bea3b39aa4a49003c829/agent/learning_graph_render.py#L330
