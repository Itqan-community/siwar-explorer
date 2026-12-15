# Siwar `root` vs Quran morphology roots

Gold roots: quran.ai fetch_word_morphology (word-level root; null = no root, e.g. particles and pronouns). Verses: 1:2-7, 112:1-4, 2:255. 72 distinct (word, root) pairs, queried with diacritics removed. Roots are compared after folding hamza and alef forms and removing spaces.

## Summary

| Measure | Result |
|---|---|
| Words that have a root | 53 |
| Siwar's most frequent root is the correct root | 35 (66%) |
| Correct root appears somewhere in Siwar's hits | 47 (89%) |
| Siwar returned no hits at all | 3 (6%) |
| Words with no root (particles, pronouns) where Siwar still returned roots | 19 of 19 |

"Most frequent root" is a simple majority over the fuzzy hits and is not something Siwar documents. A consumer would need a rule like this to pick one root.

Most common wrong top roots across all 72 words: `ء ب ء` (18 words), `ء ي ي` (2 words), `ل م` (2 words). When one root wins for many unrelated words (including particles that have no root), the endpoint is matching on something other than the word's root.

## Per word

| Word | Gold root | Siwar top root | Hits | Top is correct | Correct root in hits |
|---|---|---|---|---|---|
| الحمد | حمد | ح م د   | 5 | yes | yes |
| لله | اله | ء ب ء | 129 | no | yes |
| رب | ربب | ر ب ب | 9 | yes | yes |
| العالمين | علم | ع ل م | 7 | yes | yes |
| الرحمان | رحم | - | 0 | no | no |
| الرحيم | رحم | ر ح م | 7 | yes | yes |
| مالك | ملك | ء ب ء | 41 | no | yes |
| يوم | يوم | ء ب ء | 53 | no | yes |
| الدين | دين | د ي ن | 9 | yes | yes |
| اياك | - | ء ي ي | 4 | n/a | n/a |
| نعبد | عبد | ء ب ء | 68 | no | yes |
| واياك | - | ء ي ي | 3 | n/a | n/a |
| نستعين | عون | - | 0 | no | no |
| اهدنا | هدي | - | 0 | no | no |
| الصراط | صرط | ص ر ط | 4 | yes | yes |
| المستقيم | قوم | ق و م | 6 | yes | yes |
| صراط | صرط | ص ر ط | 3 | yes | yes |
| الذين | - | ن ق ض | 3 | n/a | n/a |
| انعمت | نعم | ن ع م | 5 | yes | yes |
| عليهم | - | ع ل و | 145 | n/a | n/a |
| غير | غير | غ ي ر | 22 | yes | yes |
| المغضوب | غضب | غ ض ب | 1 | yes | yes |
| ولا | - | ء ب ء | 120 | n/a | n/a |
| الضالين | ضلل | ض ي ل | 1 | no | no |
| قل | قول | ق ل ل | 12 | no | yes |
| هو | - | ء ب ء | 44 | n/a | n/a |
| الله | اله | ء ب ء | 124 | no | yes |
| احد | احد | ح د د | 17 | no | yes |
| الصمد | صمد | ص م د | 5 | yes | yes |
| لم | - | ل م | 25 | n/a | n/a |
| يلد | ولد | و ل د | 9 | yes | yes |
| ولم | - | ل م | 27 | n/a | n/a |
| يولد | ولد | و ل د | 6 | yes | yes |
| يكن | كون | ك ن ن | 22 | no | yes |
| له | - | ء ب ء | 66 | n/a | n/a |
| كفوا | كفا | ك ف ف | 21 | no | yes |
| لا | - | ء ب ء | 95 | n/a | n/a |
| الاه | اله | ء ل و | 15 | no | no |
| الا | - | ء ل و | 28 | n/a | n/a |
| الحي | حيي | ح ي ي | 26 | yes | yes |
| القيوم | قوم | ق و م | 3 | yes | yes |
| تاخذه | اخذ | ء خ ذ | 8 | yes | yes |
| سنة | وسن | س ن ن | 21 | no | yes |
| نوم | نوم | ن و م | 7 | yes | yes |
| ما | - | ء ب ء | 192 | n/a | n/a |
| في | - | ء ب ء | 235 | n/a | n/a |
| السماوات | سمو | س م و | 6 | yes | yes |
| وما | - | ء ب ء | 193 | n/a | n/a |
| الارض | ارض | ء ب ء | 77 | no | yes |
| من | - | ء ب ء | 248 | n/a | n/a |
| ذا | - | ء ب ء | 202 | n/a | n/a |
| الذي | - | ل ذ ي | 6 | n/a | n/a |
| يشفع | شفع | ش ف ع | 13 | yes | yes |
| عنده | عند | ع ن د | 14 | yes | yes |
| باذنه | اذن | ء ذ ن | 27 | yes | yes |
| يعلم | علم | ع ل م | 19 | yes | yes |
| بين | بين | ب ي ن | 43 | yes | yes |
| ايديهم | يدي | ي د ي | 9 | yes | yes |
| خلفهم | خلف | خ ل ف | 21 | yes | yes |
| يحيطون | حوط | ح و ط | 2 | yes | yes |
| بشيء | شيا | ش ي ء | 22 | yes | yes |
| علمه | علم | ع ل م | 15 | yes | yes |
| بما | - | ء ب ء | 195 | n/a | n/a |
| شاء | شيا | ش ي ء | 3 | yes | yes |
| وسع | وسع | و س ع | 11 | yes | yes |
| كرسيه | كرس | ك ر س | 3 | yes | yes |
| والارض | ارض | ء ب ء | 77 | no | yes |
| ييوده | اود | ي و د | 1 | no | no |
| حفظهما | حفظ | ح ف ظ | 5 | yes | yes |
| وهو | - | ء ب ء | 46 | n/a | n/a |
| العلي | علو | ع ل و | 38 | yes | yes |
| العظيم | عظم | ع ظ م | 7 | yes | yes |
