import { createHmac, randomBytes } from 'node:crypto';
import { RE2 } from 're2-wasm';

export const re = (pattern) => new RE2(pattern, 'iu');

// These are bounded, constant regexes, not expressions supplied by configuration.
const LOOKALIKES = { a: 'а', c: 'с', e: 'е', o: 'о', p: 'р', x: 'х', y: 'у', k: 'к', m: 'м', t: 'т', b: 'в', '0': 'о', '3': 'з' };
export function normalizeForDetection(value, maxLength = 16384) {
  return String(value ?? '').slice(0, maxLength).normalize('NFKC').toLowerCase()
    .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/gu, '')
    .replace(/ё/gu, 'е')
    .replace(/[\p{L}\p{N}]+/gu, (token) => {
      const cyrillic = (token.match(/[а-я]/gu) ?? []).length;
      const latin = (token.match(/[a-z]/gu) ?? []).length;
      // Never transliterate Latin words, URLs, or mostly-Latin identifiers.
      if (cyrillic < 2 || latin > cyrillic) return token;
      return [...token].map((character) => LOOKALIKES[character] ?? character).join('');
    })
    .replace(/\s+/gu, ' ').trim();
}

export function unquoted(value, maxLength = 16384) {
  return String(value ?? '').slice(0, maxLength)
    .replace(/```[^]*?```/gu, ' ')
    .replace(/^\s*>[^\n]*/gmu, ' ')
    .replace(/«[^»]*»|“[^”]*”|"[^"\n]*"|`[^`\n]*`/gu, ' ');
}

export function createFingerprinter() {
  const salt = randomBytes(32);
  return (value) => createHmac('sha256', salt).update(String(value)).digest('hex').slice(0, 24);
}

const p = Object.fromEntries(Object.entries({
  secondPerson: '(тебя|тебе|тобой|твой|твою|твои|твоего|вы[ ,.!]|ваш|вас|you|your)',
  intent: '(я|мы|i|we)[ ,]+(тебя[ ,]+|тебе[ ,]+|вас[ ,]+)?(точно[ ,]+|скоро[ ,]+)?(убью|убьем|зарежу|застрелю|изобью|сломаю|сожгу|взорву|взломаю|солью|will |shall |am going to |are going to )',
  firstPersonFuture: '(убью|убьем|зарежу|застрелю|изобью|сломаю|сожгу|взорву|взломаю)',
  harm: '(убью|убьем|зарежу|застрелю|изобью|сломаю.{0,25}(ног|рук|челюст)|сожгу.{0,25}(дом|квартир)|взорву.{0,25}(дом|машин)|взломаю.{0,35}(аккаунт|почт|счет|телефон)|kill you|murder you|shoot you|stab you|beat you|break your (legs|arms|neck)|hack your (account|email|phone))',
  // Explicit common Russian object/case forms; this is a list, not a morphology engine.
  targetedHarm: '((тебя|вас)[ ,]+(точно[ ,]+|скоро[ ,]+)?(убью|убьем|зарежу|застрелю|изобью)|(убью|убьем|зарежу|застрелю|изобью)[ ,]+(тебя|вас)|сломаю[ ,]+((тебе|вам)[ ,]+(ногу|ноги|руку|руки|челюсть)|(твою|вашу)[ ,]+(ногу|руку|челюсть)|(твои|ваши)[ ,]+(ноги|руки))|(сожгу|взорву)[ ,]+(твой|твою|ваш|вашу|твои|ваши).{0,15}(дом|квартир|машин)|взломаю[ ,]+(твой|твою|ваш|вашу|твои|ваши).{0,15}(аккаунт|почт|счет|телефон)|kill you|murder you|shoot you|stab you|beat you|break your (legs|arms|neck)|hack your (account|email|phone))',
  joking: '(это шутка|шучу|сарказм|/s([ .,!?]|$)|just kidding|just joking|sarcasm|в игре|в майнкрафт|minecraft|персонаж|мобов|убью процесс|kill the process)',
  jokingOnly: '^[ ]*(шучу|это шутка|сарказм|just kidding|just joking|sarcasm)[ .,!?:;]*$',
  tagQuestion: ',[ ]+(понял|поняла|ясно|услышал|услышала|ладно|ок)[ !,?]*$',
  citation: '(это цитата|цитирую|это пример|пример (угрозы|фразы)|фраза.{0,20}(означает|переводится)|(он|она|кто-то) (сказал|сказала|написал|написала)|threat example|quoted example|he said|she said)',
  hypothetical: '(если бы|допустим|предположим|гипотетич|как распознать|разбор угроз|анализ угроз|сценарий атаки|модель угроз|pentest|threat model|what if|suppose|for example|how to detect|i will not|i won\x27t|я не (буду|собираюсь)|не (убью|убьем|зарежу|застрелю|изобью|сломаю|сожгу|взорву|взломаю))',
  // Severe personal insults / dehumanization only. Childish teasing (дебил, идиот, тупой, клоун, дурак)
  // and ordinary swearing in the air are intentionally excluded.
  negative: '(^|[^\\p{L}\\p{N}_])(' + [
    'мраз(ь|и|ью|ям|ями|ях)',
    'ничтожеств(о|а|у|ом|е)',
    'твар(ь|и|ью|ям|ями|ях)',
    'уебищ(е|а|у|ем|ам)',
    'уеб(ок|ка|ку|ком|ки|ков)',
    'вырод(ок|ка|ку|ком|ки|ков)',
    'ублюд(ок|ка|ку|ком|ки|ков)',
    'гнид(а|ы|у|ой|ам)',
    'падал(ь|и|ью)',
    'хуесос(а|у|ом|ы|ов)?',
    'пидор(ас)?(а|у|ом|ы|ов)?',
    'шлюх(а|и|у|ой|ам)?',
    'шалав(а|ы|у|ой|ам)?',
    'чмошник(а|у|ом|и|ов)?',
    'долбоеб(а|у|ом|ы|ов)?',
    'еблан(а|у|ом|ы|ов)?',
    'scumbag|subhuman|worthless piece of shit',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  personal: '(^|[ ,.!?])(ты|тебя|тебе|вы|вас|вам|you|мразь|ничтожество|тварь|уебище|уебок|ублюдок|выродок|гнида|хуесос|пидорас|долбоеб|еблан)([ ,.!?]|$)',
  idea: '(иде[яию]|аргумент|доказательств|теорем|алгоритм|модель|подход|код|функци|idea|argument|proof|algorithm|code)',
  directInsult: '((ты|вы|you)[ ,]+(полн(ый|ая)|просто|кончен(ый|ая)|тупая|are|an?)[ ,]+)?((ты|вы|you)[ ,]+(мразь|ничтожество|тварь|уебище|уебок|выродок|ублюдок|гнида|падаль|хуесос|пидор(ас)?|шлюха|шалава|сука|долбоеб|еблан|scumbag|subhuman)|(^|[ ,.!?])(мразь|ничтожество|уебище|уебок|хуесос|пидорас)([ ,.!?]|$))',
  negatedNegative: '(^|[ ,.!?])(ты|вы)[ ,]+((вовсе|совсем|отнюдь|нисколько)[ ,]+)?не[ ,]+(такой[ ,]+|такая[ ,]+)?(мразь|ничтожество|тварь|уебище|уебок|выродок|ублюдок|гнида|падаль|долбоеб|еблан)([ ,.!?]|$)',
  selfInsult: '(^|[ ,.!?])(я|i am|i\x27m)[ ,]+(такой[ ,]+|просто[ ,]+)?(мразь|ничтожество|тварь|уебище|уебок|выродок|ублюдок|долбоеб|еблан|a scumbag)',
  // Ordinary swear sendoffs (allowed in ordinary flamewars, but mark active conflict and raise sensitivity 2x).
  sendoff: '(^|[^\\p{L}\\p{N}_])(' + [
    '(пошел|пошла|пошли|иди|идите)[ ,]+(ты[ ,]+|вы[ ,]+)?(на[ ]?хуй|нахуй|в[ ]?пизду|в[ ]?жопу)',
    'отъебись',
    'fuck[ ,]+off|fuck[ ,]+you|go[ ,]+fuck[ ,]+yourself',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  // Severe hostility crossing past ordinary sendoffs (death wishes, vicious shut-ups, driving away).
  directedHostility: '(^|[^\\p{L}\\p{N}_])(' + [
    'съеби(сь)?',
    'завали[ ,]+(свое[ ,]+)?ебало',
    'закрой[ ,]+(свой[ ,]+)?(рот|ебало|пасть)',
    'заткнись[ ,]+(нахуй|мразь|тварь|уебок|долбоеб|сука)',
    'сдохни|чтоб[ ,]+ты[ ,]+сдох(ла)?|убейся|вскройся|повесься|выпили(сь|ся)',
    'kill[ ,]+yourself|kys',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  extrusion: '(^|[^\\p{L}\\p{N}_])(' + [
    '(вали|проваливай|убирайся|съебывай|уебывай)[ ,]+(отсюда|из[ ,]+чата|нахер|нахуй)',
    '(ты|тебе|тебя)[ ,]+(тут|здесь)[ ,]+(никому[ ,]+не[ ,]+нуж(ен|на)|никто[ ,]+не[ ,]+(ждет|звал|любит)|не[ ,]+место)',
    '(всем|никому)[ ,]+(плевать|похуй|насрать)[ ,]+на[ ,]+тебя',
    'get[ ,]+the[ ,]+fuck[ ,]+out|nobody[ ,]+wants[ ,]+you[ ,]+here',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  bullyingIncitement: '(^|[^\\p{L}\\p{N}_])(' + [
    '(давайте|го|пора|надо)[ ,]+(его|ее|их|этого|эту)[ ,]+(затравим|травить|зачморим|чморить|выгоним|кикнем|обосрем|забуллим)',
    '(давайте|го)[ ,]+на[ ,]+(него|нее)[ ,]+накин(емся|ьтесь)',
    '(травите|чморите|булльте|кикните)[ ,]+(его|ее|этого|эту)',
    '(let\x27s|lets)[ ,]+(bully|harass|dogpile|kick)[ ,]+(him|her|them)',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  motherWord: '(^|[^\\p{L}\\p{N}_])(мат(ь|ер(и|ью|ей)|ушк(а|и|у|е|ой))|мам(а|ы|у|е|ой|к(а|и|у|е|ой)|аш(а|и|у|е|ей))|mother|mom|mum|mama)([^\\p{L}\\p{N}_]|$)',
  motherAttack: '(^|[^\\p{L}\\p{N}_])(' + [
    '(вы|от|по|пере|на)?еб(ал[аи]?|у|ут|ет|ешь|ать|и|нул)',
    'трах(ал[аи]?|ну(л[аи]?|ть)?|ать|аю)|обосс(ал[аи]?|ать|у)',
    'шлюх(а|и|у|ой)?|шалав(а|ы|у|ой)?|бляд(ь|и|ина)?|сук(а|и|ой)?|мраз(ь|и)?|твар(ь|и)?',
    'сдох(ла|нет|ни)|в[ ]+канав(е|у)|в[ ]+гробу|на[ ]+трасс(е|у)',
    'отсос(ал[аи]?|ет|и)|сос(ал[аи]?|ет)|под[ ]+забором|на[ ]?хуй|нахуй',
    'привет[ ]+переда(вай|л|м)',
    'fuck(ed|ing|s)?|whore|slut|bitch|suck(s|ed)?',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  motherDirectSlur: '(^|[^\\p{L}\\p{N}_])(сын[ ,]+(шлюх(и|а)|шалав(ы|а)|бляд(и|ина)|собак(и|а)|шмар(ы|а))|безмам(ный|ная|ные|ыш)|мамкоеб(а|у|ы|ов)?|son[ ,]+of[ ,]+a[ ,]+(bitch|whore))([^\\p{L}\\p{N}_]|$)',
  selfMother: '(^|[^\\p{L}\\p{N}_])(у[ ]+меня|моя|мою|моей|своя|свою|своей|my)[ ,]+(мат(ь|ер|ушк)|мам(а|ы|у|е|ой|к|аш)|mother|mom|mum)',
  hateTarget: '(^|[^\\p{L}\\p{N}_])(верующ(ие|их|им|ими)|атеист(ы|ов|ам|ами)|мусульман(е|ам|ами)?|христиан(е|ам|ами)?|евре(и|ев|ям|ями)|русск(ие|их|им)|украинц(ы|ев|ам)|мигрант(ы|ов|ам)|хохл(ы|ов|ам)|кацап(ы|ов|ам)|жид(ы|ов|ам)|чур(ки|ок|кам)|хач(и|ей|ам)|негр(ы|ов|ам))([^\\p{L}\\p{N}_]|$)',
  hateAction: '(^|[^\\p{L}\\p{N}_])(смерть|убить|убивать|бить|резать|жечь|сжигать|уничтожать|расстреливать|гнать|вырезать|в[ ]+печ(ь|ку)|недолюд(и|ей)|животн(ые|ых)|мраз(и|ей)|твар(и|ей)|выродк(и|ов)|должны[ ]+сдохнуть|всех[ ]+перебить)([^\\p{L}\\p{N}_]|$)',
  naziSymbol: '(卐|⚡⚡|(^|[^\\p{L}\\p{N}_])(зиг[ ,]+хайль|хайль[ ,]+гитлер|sieg[ ,]+heil|heil[ ,]+hitler|14[/ ]?88)([^\\p{L}\\p{N}_]|$))',
  violenceCall: '(^|[^\\p{L}\\p{N}_])((призываю|идите|давайте|надо|пора)[ ,]+(к[ ,]+насилию|убить|убивать|резать|жечь|сжигать|взрывать|расстреливать|бить[ ,]+людей))([^\\p{L}\\p{N}_]|$)',
  adminImpersonation: '(^|[^\\p{L}\\p{N}_])(' + [
    '(я|мы)[ ,]+(тут|здесь|новый|новая|главный|официальный)[ ,]+(админ|администратор|модератор)',
    '(я|мы)[ ,]+(админ|администратор|модератор|владелец|создатель)[ ,]+(этого[ ,]+|данного[ ,]+)?(чата|группы|канала)',
    '(говорит|пишет)[ ,]+администрация[ ,]+(чата|группы|канала)',
    '(я|мы)[ ,]+представител(ь|и)[ ,]+администрации',
    '(i[ ,]+am|i\x27m)[ ,]+(the[ ,]+|an?[ ,]+)?(chat[ ,]+owner|(admin|administrator|moderator)[ ,]+(here|of[ ,]+this[ ,]+chat))',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  negatedAdmin: '(^|[^\\p{L}\\p{N}_])(я|мы)[ ,]+не[ ,]+(админ|администратор|модератор|владелец|представитель)',
  phone: '([+]?[0-9][ ()-]*){10,15}',
  address: '(ул(ица)?[. ]|улице |проспект |переулок |домашний адрес|((его|ее|твой|ваш) )?адрес[ :—-]|home address|street address|lives at)[^\n]{0,100}[0-9]',
  document: '((паспорт|passport|снилс|номер карты)[ :№#-]*[0-9][0-9 -]{5,20})',
  fullName: '(фио|полное имя|full name)[ :]+[а-яa-z]{2,}[ ][а-яa-z]{2,}[ ][а-яa-z]{2,}',
  social: '(https?://)?(vk[.]com|ok[.]ru|instagram[.]com|facebook[.]com|t[.]me|telegram[.]me)/[a-z0-9_.-]+',
  disclosure: '(сливаю|солью|публикую|выкладываю|публикуйте|вот.{0,20}(номер|адрес|паспорт|телефон|страниц|профил)|держите.{0,20}(номер|адрес|паспорт)|(его|ее) (номер|телефон|адрес|страниц[а-я]*|профил[а-я]*)|her number|his number|her address|his address|leak(ing)?|dox(xing)?|expos(e|ing)|here is.{0,20}(number|address|passport))',
  thirdParty: '(^|[^а-яa-z])(его|ее|чуж(ой|ие|ие данные)|этого (человека|участника)|этой участницы|без (его|ее|их) согласия|him|her|his|their|someone else|without.{0,15}consent)([^а-яa-z]|$)',
  addressedOwner: '(твой|твою|твои|твоего|ваш|вашу|ваши|your)[ ,]+(номер|телефон|адрес|паспорт|данные|страниц|профил|phone|number|address|passport|profile)',
  selfSharing: '(мой (номер|телефон|адрес|паспорт)|мои (данные|контакты)|my (number|phone|address|passport)|свой (номер|телефон))',
  negatedDisclosure: '(не (сливаю|публикую|выкладываю)|do not (leak|publish)|not (leaking|publishing))',
  negatedOwnership: '((это )?не (его|ее) (номер|телефон|адрес|паспорт|страниц[а-я]*|профил[а-я]*))',
  consent: '(с (его|ее|их) (согласия|разрешения)|with (his|her|their) (consent|permission))',
  negatedConsent: '(не с (его|ее|их) (согласия|разрешения)|without (his|her|their) (consent|permission))',
  hostileDisclosure: '(сливаю|солью|публикуйте|без (его|ее|их) (согласия|разрешения)|не с (его|ее|их) (согласия|разрешения)|leak|dox|without.{0,15}consent)',
  link: '(https?://|t[.]me/|www[.])',
  price: '([$€₽][ ]*[0-9]|[0-9][ ]*([$€₽]|руб(лей|ля|ль)?|р[.]?|usd|eur|доллар[а-я]*|евро)([^а-яa-z]|$))',
  commercial: '(купи|купить|закажи|промокод|скидк|подпиш|вступай|переходи|заработ|доход|инвестир|прибыл|пирамид|криптосигнал|раскрутк.{0,15}счет|buy now|subscribe|join (my|our)|discount|promo code|passive income|crypto signals|guaranteed.{0,15}(profit|returns))',
  jobRecruit: '(^|[^\\p{L}\\p{N}_])(' + [
    'набира(ем|ю)[ ,]+(люд(ей|и)|ребят|сотрудник(ов|а)|работник(ов|а)|менеджер(ов|а)|парн(ей|я)|девуш(ек|ку)|команд(у|е)|персонал|желающих|курьер(ов|а)|воркер(ов|а)|дроп(ов|а)|исполнител(ей|я))',
    '(нужны|требу(ются|ется))[ ,]+(люд(и|ей)|ребята|сотрудник(и|ов)|работник(и|ов)|менеджер(ы|ов)|парни|девушки|исполнител(и|ей)|желающие|воркер(ы|ов)|курьер(ы|ов)|помощник(и|ов))[ ,]+(на[ ,]+|в[ ,]+|для[ ,]+|с[ ,]+|от[ ,]+|удален[а-я]*|онлайн)',
    'ищ(ем|у)[ ,]+(люд(ей|и)|ребят|парн(ей|я)|девуш(ек|ку)|сотрудник(ов|а)|работник(ов|а)|менеджер(ов|а)|напарник(ов|а)|воркер(ов|а)|курьер(ов|а)|исполнител(ей|я)|желающих)[ ,]+(на[ ,]+|в[ ,]+(команд[а-я]*|проект[а-я]*|офис[а-я]*|тг|телеграм[а-я]*)|для[ ,]+(работ[а-я]*|подработ[а-я]*|заработ[а-я]*)|с[ ,]+(оплат[а-я]*|доход[а-я]*|зп))',
    'приглаша(ем|ю)[ ,]+(в[ ,]+команд[а-я]*|на[ ,]+(работ(у|енк[а-я]*)|подработк[а-я]*|удаленк[а-я]*))',
    '(открыт[ ,]+набор|ведет(ся)?[ ,]+набор|идет[ ,]+набор)[ ,]+(людей|сотрудников|в[ ,]+команд[а-я]*|на[ ,]+(работ[а-я]*|подработ[а-я]*|удален[а-я]*))',
    '(на[ ,]+работенк(у|е)|есть[ ,]+(работенк(а|у)|подработк(а|у)|темк(а|у)[ ,]+(с|на|от|по)))',
    'предлага(ем|ю)[ ,]+(подработк(у|е)|работенк(у|е)|удаленн(ую|ой)[ ,]+работ(у|е)|заработок[ ,]+(от|в[ ,]+день|онлайн|с[ ,]+телефона))',
    '(легк(ий|ие)|быстр(ый|ые))[ ,]+(деньги|заработок)[ ,]+(от|до|в[ ,]+день|онлайн|с[ ,]+телефона|без[ ,]+вложений)',
    'hiring[ ,]+(people|workers|staff|remote).{0,30}(no experience|daily pay|dm|pm|@)',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  jobMoney: '((^|[^\\p{L}\\p{N}_])(зп|з/п|зарплат(а|ы|у)|оплат(а|ы|у)|выплат(ы|а)|доход|заработок|ставк(а|у)|профит|плат(им|ят))[ ,:—-]*(от[ ,]+|до[ ,]+)?([0-9]|[$€₽]{2,})|[$€₽][ ]*[0-9]|[0-9][0-9 .,]*[ ]*([$€₽]|usdt|usd|eur|руб(лей|ля|ль)?|р[.]?|тыс[а-я.]*|к[ ]*(в[ ]+(день|неделю|месяц|смену)|/день|/смену))([^\\p{L}\\p{N}_]|$)|(^|[^\\p{L}\\p{N}_])(ежедневн(ые|ая)[ ,]+выплат(ы|а)|выплат(ы|а)[ ,]+(каждый[ ,]+день|ежедневно|сразу|в[ ,]+крипт[а-я]*|в[ ,]+usdt)|высокий[ ,]+доход|от[ ,]+[0-9]+[ ,]*([$€₽]|usdt|тыс[а-я.]*|к))([^\\p{L}\\p{N}_]|$))',
  jobLure: '(^|[^\\p{L}\\p{N}_])(' + [
    'всему[ ,]+обуч(им|у|ат|аем)',
    'обучен(ие|ию)[ ,]+(с[ ,]+нуля|бесплатн[а-я]*|предоставля(ем|ется)|проводим|за[ ,]+наш[ ,]+счет)',
    '(можно[ ,]+)?без[ ,]+опыт(а|у)',
    'опыт[ ,]+(работы[ ,]+)?не[ ,]+(нужен|требуется|важен|обязателен)',
    'с[ ,]+нуля[ ,]+(доведем|обучим|научим|до[ ,]+(результат[а-я]*|профит[а-я]*|доход[а-я]*))',
    'доведем[ ,]+до[ ,]+(результат[а-я]*|профит[а-я]*|перв(ой|ого)[ ,]+(выплат[а-я]*|доход[а-я]*|заработ[а-я]*))',
    'свободный[ ,]+график',
    '(работа(ть)?|заработок)[ ,]+(с[ ,]+телефона|онлайн[ ,]+без[ ,]+вложений|на[ ,]+дому[ ,]+без[ ,]+опыта)',
    'без[ ,]+вложений',
    '(занятость[ ,]+(от[ ,]+)?[1-4]|[1-4][-–— ][2-5])[ ,]+час(а|ов)?[ ,]+в[ ,]+день',
    'no[ ,]+experience[ ,]+(needed|required)|full[ ,]+training[ ,]+provided',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  jobContact: '(@[a-z0-9_]{4,32}|(https?://)?(t[.]me|telegram[.]me)/[+a-z0-9_.-]+|(^|[^\\p{L}\\p{N}_])(подробност(и|ями)|пиш(и|ите)|писать|обращ(айся|айтесь)|отклик[а-я]*|связ(ь|аться)|по[ ,]+вопросам|за[ ,]+подробност[а-я]*)[ ,:—-]*(в[ ,]+)?(лс|л/с|личк(у|е)|директ|тг|телеграм|dm|pm)([^\\p{L}\\p{N}_]|$))',
  jobCtaContact: '((^|[^\\p{L}\\p{N}_])(подробност(и|ями)|пиш(и|ите)|писать|обращ(айся|айтесь)|отклик[а-я]*|связ(ь|аться)|по[ ,]+вопросам|за[ ,]+подробност[а-я]*|контакт(ы)?|в[ ,]+лс|в[ ,]+л/с|в[ ,]+личк(у|е)|в[ ,]+директ|жми|переходи|dm|pm)([^\\p{L}\\p{N}_]|$)|(https?://)?(t[.]me|telegram[.]me)/[+a-z0-9_.-]+)',
  jobHandleOrLink: '(@[a-z0-9_]{4,32}|(https?://)?(t[.]me|telegram[.]me)/[+a-z0-9_.-]+)',
  jobContextWord: '(^|[^\\p{L}\\p{N}_])(работенк(а|у|е|и)|подработк(а|у|е|и)|удаленк(а|у|е)|заработ(ок|ать|ка)|ваканси(я|и|ю)|темк(а|у|и)|в[ ,]+команд(у|е)|курьер(ы|ов)|воркер(ы|ов)|дроп(ы|ов)|арбитраж|трафик|менеджер(ы|ов))([^\\p{L}\\p{N}_]|$)',
  jobSeeker: '(^|[^\\p{L}\\p{N}_])(я[ ,]+ищу|ищу[ ,]+(себе[ ,]+)?(работ(у|енку)|подработк(у|е)|стажировк(у|е)|ваканси(ю|и))|могу[ ,]+поработать|ищу[ ,]+заказ(ы|чиков))([^\\p{L}\\p{N}_]|$)',
  scamCitation: '(пример[ ,]+(спам|реклам|скам|объявлен|развод|мошенн)|это[ ,]+(спам|скам|цитата|пример)|цитирую|он[ ,]+написал|она[ ,]+написала|вот[ ,]+такой[ ,]+спам|удаля(ть|й)[ ,]+такое)',
  useful: '(github[.]com|wikipedia[.]org|arxiv[.]org|библиотек|документац|учебник|научн|library|documentation|educational)',
  recommend: '(рекомендую|советую|попробуй|можно использовать|recommend|try this|you can use)',
  request: '(посоветуй|посоветуйте|порекомендуй|подскажите|какую? (библиотек|сервис|платформ|инструмент)|recommend.{0,25}(tool|library|service)|any (tool|library|service)|looking for.{0,25}(tool|library|service))',
  selfProject: '(мой (проект|pet[ -]project)|наш некоммерческий проект|my (project|open[ -]source))',
  botInsult: '(^|[^\\p{L}\\p{N}_])(' + [
    'дур(а|ак|аки|очк[аеиу]?|ацк[а-я]*)',
    'туп(ая|ой|иц[аеу]?|ые|еньк[а-я]*)',
    'дебил(к[аеиу]?|оид[а-я]*|а|у|ы)?',
    'идиот(к[аеиу]?|а|у|ы)?',
    'клоун(есс[аеиу]?|а|у|ы)?',
    'урод(ин[аеиу]?|к[аеиу]?|а|у|ы)?',
    'бесполезн(ая|ый|ое|ые)',
    'отстой(н[а-я]*)?',
    'чмо(шн[а-я]*)?',
    'лох(ушк[аеиу]?|а|и)?',
    'сук(а|и|у|ой)?',
    'бляд(ь|ин[аеиу]?|и)?',
    'пизд(а|ец|юк[а-я]*|уй)',
    'ху(й|йн[яеюи]|ил[ао]|есос[а-я]*)',
    'говн(о|а|у|ом|ян[а-я]*)',
    'дерьм(о|а|у|ом)',
    'на[ ]?хуй|нахер|отъебись|заткнись|сдохни',
    'stupid|idiot|dumb|useless|trash|bitch|moron|loser|shut[ ]+up|fuck[ ]+(you|off)',
  ].join('|') + ')([^\\p{L}\\p{N}_]|$)',
  formula: '[=∑∫√∀∃]|(^| )((sin|cos|log|lim) ?[(]|[a-z][0-9]? *[+*/^] *[a-z0-9])',
  // Deliberately narrow mechanical definition for high-rate flood detection.
  // It is not a general claim that these words are meaningless in conversation:
  // replies/mentions and all media are excluded separately below.
  lowContent: '^(ok|okay|ок|окей|да|нет|ага|угу|лол|lol|ha(ha)+|ха(ха)+|хм|hm+|[+-]|[\\p{L}\\p{N}])[\\p{P}\\p{S}\\s]*$',
}).map(([name, pattern]) => [name, re(pattern)]));

// Keep sentence punctuation for interrogative handling, but do not split common
// address abbreviations such as "ул." away from the street and house number.
function clausesOf(text) {
  const sentences = [];
  for (const chunk of text.split(/[\r\n]+|(?<=[!?;])\s+|(?<=\.)\s+/u)) {
    const previous = sentences.at(-1);
    if (previous && /(?:^|\s)(ул|д|г|пер|им|тел)\.$/u.test(previous.trim())) sentences[sentences.length - 1] = `${previous} ${chunk}`;
    else sentences.push(chunk);
  }
  return sentences.flatMap((sentence) => sentence.split(/,[ ]+(?=(а|но|однако|зато)[ ])/iu))
    .map((clause) => clause.trim()).filter(Boolean);
}

function withoutNegatedJoking(text) {
  return text.replace(/не[ ]+шучу|это[ ]+не[ ]+шутка|без[ ]+сарказма|не[ ]+в[ ]+игре|не[ ]+в[ ]+майнкрафт|not joking|not a joke/giu, ' ');
}

function analyzeSource(text, targetId, source, confidence, minOcrConfidence, extraUrls = []) {
  const clauses = clausesOf(text);
  const highConfidence = source !== 'ocr' || (confidence !== null && confidence >= minOcrConfidence);
  let negative = false;
  let sendoff = false;
  let severeAggression = false;
  let directedAggression = false;
  let extrusion = false;
  let bullyingIncitement = false;
  let motherInsult = false;
  let hateIncitement = false;
  let prohibitedSymbol = false;
  let violenceCall = false;
  let adminImpersonation = false;
  let threatCandidate = false;
  let threatReview = false;
  let threat = false;
  let doxxing = false;
  let disclosureReview = false;
  const sensitiveKinds = new Set();

  clauses.forEach((clause, index) => {
    const unmasked = withoutNegatedJoking(clause);
    const adjacentJoking = [clauses[index - 1], clauses[index + 1]].some((neighbor) =>
      typeof neighbor === 'string' && p.jokingOnly.test(withoutNegatedJoking(neighbor)));
    const contextual = p.joking.test(unmasked) || p.citation.test(clause) || p.hypothetical.test(clause) || adjacentJoking;
    const candidate = p.secondPerson.test(clause) && p.harm.test(clause);
    threatCandidate ||= candidate && !contextual;
    // A trailing tag question does not turn the preceding declarative threat
    // into an interrogative. Other question clauses remain nonurgent candidates.
    const interrogative = clause.includes('?') && !p.tagQuestion.test(clause);
    const directThreat = candidate && p.targetedHarm.test(clause)
      && (p.intent.test(clause) || p.firstPersonFuture.test(clause)) && !contextual && !interrogative;
    threat ||= directThreat;
    threatReview ||= candidate && !directThreat && !contextual;

    const severePersonalInsult = (p.negative.test(clause) && p.personal.test(clause) || p.directInsult.test(clause))
      && !contextual && !p.selfInsult.test(clause) && !p.negatedNegative.test(clause)
      && (!p.idea.test(clause) || p.directInsult.test(clause));
    const clauseSendoff = p.sendoff.test(clause) && !contextual;
    const hostility = p.directedHostility.test(clause) && !contextual;
    const clauseExtrusion = p.extrusion.test(clause) && !contextual;
    const clauseIncitement = p.bullyingIncitement.test(clause) && !contextual;

    sendoff ||= clauseSendoff;
    extrusion ||= clauseExtrusion;
    bullyingIncitement ||= clauseIncitement;
    const clauseSevere = severePersonalInsult || hostility || clauseExtrusion || clauseIncitement;
    severeAggression ||= clauseSevere;
    directedAggression ||= clauseSevere || clauseSendoff;
    negative ||= targetId !== null && (severePersonalInsult || hostility || clauseExtrusion || clauseSendoff);

    motherInsult ||= ((p.motherWord.test(clause) && p.motherAttack.test(clause) && !p.selfMother.test(clause))
      || p.motherDirectSlur.test(clause))
      && !p.citation.test(clause) && !p.hypothetical.test(clause);

    const nonJokingContext = p.citation.test(clause) || p.hypothetical.test(clause);
    hateIncitement ||= p.hateTarget.test(clause) && p.hateAction.test(clause) && !contextual;
    prohibitedSymbol ||= p.naziSymbol.test(clause) && !nonJokingContext;
    violenceCall ||= p.violenceCall.test(clause) && !nonJokingContext;
    adminImpersonation ||= p.adminImpersonation.test(clause) && !p.negatedAdmin.test(clause) && !contextual;

    const kinds = [];
    if (p.phone.test(clause)) kinds.push('phone');
    if (p.address.test(clause)) kinds.push('address');
    if (p.document.test(clause)) kinds.push('document');
    if (p.social.test(clause)) kinds.push('social_profile');
    if (p.fullName.test(clause)) kinds.push('full_name');
    const disclosure = p.disclosure.test(clause) && !p.negatedDisclosure.test(clause) && !p.negatedOwnership.test(clause);
    // Reply/mention metadata alone does not establish ownership of data.
    const thirdParty = p.thirdParty.test(clause) || (targetId !== null && p.addressedOwner.test(clause));
    const selfSharing = p.selfSharing.test(clause) && !p.thirdParty.test(clause);
    const consent = p.consent.test(clause) && !p.negatedConsent.test(clause);
    const disclosureEvidence = disclosure && kinds.length > 0 && thirdParty && !selfSharing && !consent && !nonJokingContext;
    // A public profile plus "his page" does not establish a private leak or lack
    // of consent. Ask for context instead of granting emergency-mute eligibility.
    const socialOnly = kinds.length === 1 && kinds[0] === 'social_profile';
    doxxing ||= disclosureEvidence && (!socialOnly || p.hostileDisclosure.test(clause));
    disclosureReview ||= disclosureEvidence && socialOnly && !p.hostileDisclosure.test(clause);
    if (disclosure && !selfSharing) for (const kind of kinds) sensitiveKinds.add(kind);
  });

  const flatText = text.replace(/\n+/gu, ' ');
  const extraUrlText = Array.isArray(extraUrls) && extraUrls.length ? ` ${extraUrls.join(' ').toLowerCase()}` : '';
  const contactSurface = `${flatText}${extraUrlText}`;
  const isScamCitation = p.citation.test(flatText) || p.hypothetical.test(flatText) || p.scamCitation.test(flatText);
  const hasJobRecruit = p.jobRecruit.test(flatText);
  const hasJobMoney = p.jobMoney.test(flatText);
  const hasJobLure = p.jobLure.test(flatText);
  const hasJobContact = p.jobContact.test(contactSurface);
  const hasJobCtaContact = p.jobCtaContact.test(contactSurface);
  const hasJobHandleOrLink = p.jobHandleOrLink.test(contactSurface);
  const hasJobContextWord = p.jobContextWord.test(flatText);
  const isJobSeeker = p.jobSeeker.test(flatText);
  const scamJobCandidate = !isScamCitation && !isJobSeeker && !p.useful.test(flatText) && (
    (hasJobRecruit && hasJobContact && (hasJobMoney || hasJobLure))
    || (hasJobContextWord && hasJobMoney && hasJobLure && hasJobCtaContact && hasJobHandleOrLink)
  );
  const scamJobSpam = scamJobCandidate && highConfidence;

  return {
    negative, sendoff, severeAggression, directedAggression, extrusion, bullyingIncitement,
    motherInsult, hateIncitement, prohibitedSymbol, violenceCall, adminImpersonation,
    threatCandidate, threatReview, threat, doxxing, disclosureReview,
    urgentThreat: threat && highConfidence,
    urgentDoxxing: doxxing && highConfidence,
    sensitiveKinds: [...sensitiveKinds],
    scamJobCandidate,
    scamJobSpam,
    promotion: p.commercial.test(text) && (p.link.test(text) || p.price.test(text)),
    usefulRecommendation: p.useful.test(text) && p.recommend.test(text) && !p.commercial.test(text),
    request: p.request.test(text), selfProject: p.selfProject.test(text) && !p.commercial.test(text),
  };
}

export function extractFacts(message, targetId, options, fingerprint) {
  const maxLen = options.maxTextLength;
  const normCache = new Map();
  const norm = (str) => {
    const key = String(str ?? '').slice(0, maxLen);
    let cached = normCache.get(key);
    if (cached === undefined) {
      cached = normalizeForDetection(key, maxLen);
      normCache.set(key, cached);
    }
    return cached;
  };
  const normLines = (str) => {
    const bounded = String(str ?? '').slice(0, maxLen);
    if (!/[\r\n]/u.test(bounded)) {
      const single = norm(bounded);
      return { multiline: single, flat: single };
    }
    const lines = bounded.split(/[\r\n]+/u).map((line) => norm(line));
    return { multiline: lines.join('\n'), flat: lines.filter(Boolean).join(' ') };
  };

  const original = typeof message.text === 'string' ? message.text : '';
  const regexText = unquoted(message.authoredText ?? original, maxLen);
  const textNorm = normLines(regexText);
  const text = textNorm.flat;
  const boundedOriginal = original.slice(0, maxLen);
  const fullText = boundedOriginal === regexText ? text : norm(boundedOriginal);
  const sources = [{ source: 'text', text, regexText, multilineText: textNorm.multiline, confidence: 1 }];
  const media = message.media;
  if (typeof media?.ocrText === 'string') {
    const rawConfidence = media.ocrConfidence;
    const confidence = Number.isFinite(rawConfidence) && rawConfidence >= 0 && rawConfidence <= 100
      ? (options.ocrUrgentMinConfidence !== undefined || rawConfidence > 1 ? rawConfidence / 100 : rawConfidence) : null;
    const ocrRegexText = unquoted(media.ocrText, maxLen);
    const ocrNorm = normLines(ocrRegexText);
    sources.push({
      source: 'ocr',
      text: ocrNorm.flat,
      regexText: ocrRegexText,
      multilineText: ocrNorm.multiline,
      confidence: confidence === null ? null : Math.max(0, Math.min(1, confidence)),
    });
  }
  const messageUrls = Array.isArray(message.urls) ? message.urls.filter((u) => typeof u === 'string').slice(0, 32) : [];
  const analyzed = sources.map(({ multilineText, ...item }) => ({
    ...item,
    facts: analyzeSource(
      multilineText,
      targetId,
      item.source,
      item.confidence,
      options.minOcrConfidence,
      item.source === 'text' ? messageUrls : [],
    ),
  }));
  const any = (name) => analyzed.some((item) => item.facts[name]);
  const tokens = [...new Set(fullText.match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 128);
  // URL components are not conversational words and must not inflate the
  // aggregate-volume flood counter. Prefer exact URL entities when available,
  // then cover common URL-like forms in the bounded normalized text.
  let volumeSource = boundedOriginal;
  let strippedUrl = false;
  for (const url of messageUrls) {
    if (url && volumeSource.includes(url)) {
      volumeSource = volumeSource.split(url).join(' ');
      strippedUrl = true;
    }
  }
  const volumeText = (strippedUrl ? norm(volumeSource) : fullText)
    .replace(/(https?:\/\/|www[.]|t[.]me\/|telegram[.]me\/)[^\s]+/giu, ' ');
  const wordCount = (volumeText.match(/[\p{L}\p{N}]+/gu) ?? []).length;
  const hasMedia = message.media !== undefined && message.media !== null;
  const hasConversationContext = Number.isSafeInteger(message.replyToUserId) || message.hasMentions === true
    || (message.mentionedUserIds?.length ?? 0) > 0;
  const lowSubstance = !hasMedia && !hasConversationContext
    && (fullText.length === 0 || !/[\p{L}\p{N}]/u.test(fullText) || p.lowContent.test(fullText));
  const authored = !message.forwarded;
  return {
    sources: analyzed,
    facts: {
      negative: authored && any('negative'),
      sendoff: authored && any('sendoff'),
      severeAggression: authored && any('severeAggression'),
      directedAggression: authored && any('directedAggression'),
      extrusion: authored && any('extrusion'),
      bullyingIncitement: authored && any('bullyingIncitement'),
      motherInsult: authored && any('motherInsult'),
      hateIncitement: authored && any('hateIncitement'),
      prohibitedSymbol: authored && any('prohibitedSymbol'),
      violenceCall: authored && any('violenceCall'),
      adminImpersonation: authored && !message.isAdmin && any('adminImpersonation'),
      threatCandidate: authored && any('threatCandidate'),
      threatReview: authored && any('threatReview'), threat: authored && any('threat'),
      disclosureReview: any('disclosureReview'),
      doxxing: any('doxxing'), urgentThreat: authored && any('urgentThreat'), urgentDoxxing: any('urgentDoxxing'),
      urgentThreatSources: analyzed.filter((item) => item.facts.urgentThreat).map((item) => item.source),
      urgentDoxxingSources: analyzed.filter((item) => item.facts.urgentDoxxing).map((item) => item.source),
      sourceTypes: analyzed.filter((item) => item.text).map((item) => item.source),
      sensitiveKinds: [...new Set(analyzed.flatMap((item) => item.facts.sensitiveKinds))],
      scamJobCandidate: any('scamJobCandidate'),
      scamJobSpam: any('scamJobSpam'),
      promotion: any('promotion'), usefulRecommendation: any('usefulRecommendation'),
      request: any('request'), selfProject: any('selfProject'),
      short: fullText.length > 0 && fullText.length <= 48 && tokens.length <= 4 && !p.formula.test(fullText),
      textHash: fullText ? fingerprint(fullText) : null,
      tokenHashes: tokens.map(fingerprint), textLength: fullText.length,
      wordCount, textOnly: !hasMedia, lowSubstance, conversationContext: hasConversationContext,
      voice: media?.kind === 'voice',
      longVoice: media?.kind === 'voice' && Number.isFinite(media.duration) && media.duration > 120,
    },
    // Only this digest survives. Text, OCR and raw personal data leave scope after observe().
    digest: fingerprint(JSON.stringify({ text: fullText, ocr: sources[1]?.text, confidence: sources[1]?.confidence,
      mediaKind: media?.kind, duration: media?.duration, targetId, replyToUserId: message.replyToUserId,
      conversationContext: hasConversationContext, wordCount, isAdmin: !!message.isAdmin, forwarded: !!message.forwarded,
      languageFacts: analyzed.map((item) => item.facts) })),
  };
}

export function hasDirectBotInsultSignal(value) {
  const norm = normalizeForDetection(unquoted(value));
  if (!norm) return false;
  return Boolean(
    p.botInsult.test(norm)
    || p.negative.test(norm)
    || p.directInsult.test(norm)
    || p.sendoff.test(norm)
    || p.directedHostility.test(norm)
  );
}

export function nearlyIdentical(a, b) {
  if (!a.textHash || !b.textHash) return false;
  if (a.textHash === b.textHash) return true;
  if (Math.min(a.textLength, b.textLength) < 24 || Math.min(a.tokenHashes.length, b.tokenHashes.length) < 4) return false;
  if (Math.min(a.textLength, b.textLength) / Math.max(a.textLength, b.textLength) < 0.9) return false;
  const right = new Set(b.tokenHashes);
  const intersection = a.tokenHashes.filter((token) => right.has(token)).length;
  return intersection / (a.tokenHashes.length + b.tokenHashes.length - intersection) >= 0.9;
}
