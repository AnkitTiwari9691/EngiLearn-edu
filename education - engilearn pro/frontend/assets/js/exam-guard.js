(() => {
    "use strict";

    const STORAGE_KEY = "engilearn_exam_guard_v1";
    const LETTERS = ["A", "B", "C", "D", "E"];
    const sampleSets = {
        cs: {
            title: "Computer Science Core Practice",
            category: "Computer Science",
            questions: [
                ["Which data structure follows FIFO order?", ["Stack", "Queue", "Tree", "Graph"], 1, "Data Structures"],
                ["What is the average time complexity of binary search on a sorted array?", ["O(n)", "O(log n)", "O(n log n)", "O(1)"], 1, "Algorithms"],
                ["Which SQL command is used to retrieve rows from a table?", ["INSERT", "UPDATE", "SELECT", "ALTER"], 2, "Databases"],
                ["Which part of an operating system chooses the next process to run?", ["Compiler", "Scheduler", "Assembler", "Loader"], 1, "Operating Systems"],
                ["Which protocol provides reliable, ordered delivery of data?", ["UDP", "IP", "TCP", "ARP"], 2, "Networking"],
                ["A primary key must be:", ["Unique and not null", "A text value", "Repeated in each row", "Optional"], 0, "Databases"],
                ["Which traversal visits a binary search tree in sorted order?", ["Preorder", "Postorder", "Inorder", "Level order"], 2, "Data Structures"],
                ["What does a deadlock require among its necessary conditions?", ["Circular wait", "Compilation", "Paging", "Preemption only"], 0, "Operating Systems"],
                ["Which layer of the OSI model routes packets between networks?", ["Physical", "Data Link", "Network", "Presentation"], 2, "Networking"],
                ["Which design principle hides implementation details behind an interface?", ["Abstraction", "Replication", "Scheduling", "Fragmentation"], 0, "Software Design"]
            ]
        },
        aptitude: {
            title: "General Aptitude Practice",
            category: "Aptitude",
            questions: [
                ["A value rises from 80 to 100. What is the percentage increase?", ["20%", "25%", "15%", "30%"], 1, "Percentages"],
                ["If 6 workers finish a task in 10 days, how many days will 12 workers take at the same rate?", ["20", "10", "5", "2"], 2, "Work and Time"],
                ["What is the next number in the sequence 3, 6, 12, 24, …?", ["30", "36", "48", "42"], 2, "Number Series"],
                ["The average of 5, 9, and 13 is:", ["8", "9", "10", "11"], 1, "Averages"],
                ["A train travels 120 km in 2 hours. Its average speed is:", ["40 km/h", "50 km/h", "60 km/h", "80 km/h"], 2, "Speed and Distance"],
                ["If 4x = 28, then x equals:", ["6", "7", "8", "9"], 1, "Algebra"],
                ["A fair coin is tossed once. The probability of tails is:", ["1/4", "1/3", "1/2", "1"], 2, "Probability"],
                ["Find the simple interest on Rs. 2,000 at 5% per year for 2 years.", ["Rs. 100", "Rs. 150", "Rs. 200", "Rs. 250"], 2, "Interest"],
                ["Which is the odd one out?", ["Square", "Triangle", "Circle", "Cube"], 3, "Reasoning"],
                ["A ratio 2:3 has a total of 25 parts. The first share is:", ["10", "12", "15", "18"], 0, "Ratios"]
            ]
        }
    };

    const state = {
        tests: [], attempts: [], source: "paste", pendingQuestions: null,
        activeTest: null, answers: {}, marked: {}, current: 0, seconds: 0,
        interval: null, awayCount: 0, warnedOnce: false, startedAt: 0,
        lastAttempt: null, toastTimer: null
    };

    const $ = (id) => document.getElementById(id);
    const safeParse = (value, fallback) => { try { return JSON.parse(value) || fallback; } catch { return fallback; } };
    const getSaved = () => safeParse(localStorage.getItem(STORAGE_KEY), { tests: [], attempts: [] });
    const save = () => {
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ tests: state.tests, attempts: state.attempts })); }
        catch { toast("This device is low on storage. Remove old tests or attempts."); }
    };
    const escapeHtml = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
    const clampNumber = (value, min, max, fallback) => {
        const number = Number(value);
        return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
    };
    const toast = (message) => {
        const node = $("egToast");
        if (!node) return;
        node.textContent = message;
        node.classList.add("show");
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(() => node.classList.remove("show"), 2800);
    };
    const topicGuess = (question) => {
        const text = String(question).toLowerCase();
        if (/database|sql|query|table|rdbms|acid/.test(text)) return "Databases";
        if (/operating system|process|deadlock|thread|cpu|memory/.test(text)) return "Operating Systems";
        if (/network|http|tcp|udp|ip |protocol|osi/.test(text)) return "Networking";
        if (/stack|queue|tree|graph|list|array/.test(text)) return "Data Structures";
        if (/algorithm|complexity|sort|search|binary/.test(text)) return "Algorithms";
        if (/speed|distance|train|time/.test(text)) return "Speed and Distance";
        if (/percent|increase|decrease/.test(text)) return "Percentages";
        return "General";
    };

    function normalizeQuestions(items) {
        return (Array.isArray(items) ? items : []).map((item, index) => ({
            id: index + 1,
            question: String(item.question || "").trim(),
            topic: String(item.topic || "General").trim().slice(0, 70) || "General",
            options: (Array.isArray(item.options) ? item.options : []).map((value) => String(value || "").trim()).filter(Boolean).slice(0, 5),
            correctAnswer: Number(item.correctAnswer),
            explanation: String(item.explanation || "").trim().slice(0, 1200)
        })).filter((item) => item.question && item.options.length >= 2 && Number.isInteger(item.correctAnswer) && item.correctAnswer >= 0 && item.correctAnswer < item.options.length);
    }

    function parseMcqs(rawText) {
        let text = String(rawText || "").replace(/\r/g, "").replace(/[\u00a0\t]+/g, " ");
        text = text
            .replace(/\s+((?:Q(?:uestion)?\s*)?\d{1,3}\s*[.)\]:-]\s+)/gi, "\n$1")
            .replace(/\s+(\(?[A-E]\)?\s*[.)\]:-]\s+)/gi, "\n$1")
            .replace(/\s+((?:Answer|Ans(?:wer)?|Correct\s+Answer)\s*[:=\-]?\s*[A-E]\b)/gi, "\n$1");
        if (!text.trim()) throw new Error("Add MCQs first. Each question needs options and a correct answer.");
        const answerKey = new Map();
        const keyIndex = text.search(/^\s*(?:answer\s*key|key)\s*:?\s*$/im);
        if (keyIndex >= 0) {
            const keyText = text.slice(keyIndex);
            for (const match of keyText.matchAll(/(?:^|\s)(\d{1,3})\s*[.)\-:]?\s*([A-E])\b/gi)) answerKey.set(Number(match[1]), match[2].toUpperCase().charCodeAt(0) - 65);
            text = text.slice(0, keyIndex);
        }
        const lines = text.split("\n");
        const starts = [];
        const questionStart = /^\s*(?:q(?:uestion)?\s*)?(\d{1,3})\s*[.)\]:-]\s*(.+?)\s*$/i;
        lines.forEach((line, index) => {
            const match = line.match(questionStart);
            if (match) starts.push({ line: index, number: Number(match[1]), first: match[2] });
        });
        const result = [];
        const optionLine = /^\s*\(?([A-E])\)?\s*[.)\]:-]\s*(.+?)\s*$/i;
        for (let i = 0; i < starts.length; i += 1) {
            const start = starts[i];
            const block = [start.first, ...lines.slice(start.line + 1, starts[i + 1]?.line ?? lines.length)].join("\n");
            const blockLines = block.split("\n");
            const options = [];
            const textLines = [];
            let topic = "";
            let explanation = "";
            let correctAnswer = answerKey.get(start.number);
            for (const line of blockLines) {
                const answer = line.match(/^\s*(?:answer|ans(?:wer)?|correct(?:\s+answer)?)\s*[:=\-]?\s*\(?([A-E])\)?\s*$/i);
                const topicLine = line.match(/^\s*topic\s*:\s*(.+)$/i);
                const explanationLine = line.match(/^\s*(?:explanation|solution|note)\s*:\s*(.+)$/i);
                const option = line.match(optionLine);
                if (answer) correctAnswer = answer[1].toUpperCase().charCodeAt(0) - 65;
                else if (topicLine) topic = topicLine[1].trim();
                else if (explanationLine) explanation = explanationLine[1].trim();
                else if (option) options[option[1].toUpperCase().charCodeAt(0) - 65] = option[2].trim();
                else if (line.trim()) textLines.push(line.trim());
            }
            const hasContiguousOptions = options.length >= 2 && options.every((option) => typeof option === "string" && option.length);
            const cleanOptions = hasContiguousOptions ? options : [];
            const question = textLines.join(" ").replace(/\s+/g, " ").trim();
            if (question && cleanOptions.length >= 2 && Number.isInteger(correctAnswer)) {
                result.push({ question, options: cleanOptions, correctAnswer, topic: topic || topicGuess(question), explanation });
            }
        }
        if (!result.length) throw new Error("No complete MCQs found. Check the numbering, A–E options, and Answer: B lines.");
        return normalizeQuestions(result);
    }

    function setSource(source) {
        state.source = source;
        document.querySelectorAll(".eg-source-tab").forEach((button) => button.classList.toggle("active", button.dataset.source === source));
        document.querySelectorAll(".eg-source-panel").forEach((panel) => {
            const active = panel.dataset.panel === source;
            panel.classList.toggle("active", active);
            panel.hidden = !active;
        });
        clearError();
    }

    function showView(name) {
        const map = { practice: "egPracticeView", exam: "egExamView", result: "egResultView", history: "egHistoryView", leaderboard: "egLeaderboardView" };
        Object.entries(map).forEach(([key, id]) => {
            const element = $(id);
            const active = key === name;
            element.hidden = !active;
            element.classList.toggle("active", active);
        });
        document.querySelectorAll(".eg-nav").forEach((button) => button.classList.toggle("active", button.dataset.view === name || (name === "exam" && button.dataset.view === "practice") || (name === "result" && button.dataset.view === "practice")));
        if (name === "history") renderHistory();
        if (name === "leaderboard") renderLeaderboard();
        if (name === "practice") renderTests();
        window.scrollTo({ top: 0, behavior: "smooth" });
    }

    function error(message) { const element = $("egError"); element.textContent = message; element.hidden = false; }
    function clearError() { const element = $("egError"); element.hidden = true; element.textContent = ""; }

    function createTest(questions, defaults = {}) {
        const normalized = normalizeQuestions(questions);
        if (!normalized.length) throw new Error("No questions with answer keys were found.");
        const test = {
            id: `eg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            title: String(defaults.title || $("egTitle").value || "My practice test").trim().slice(0, 90),
            category: String(defaults.category || $("egCategory").value || "General").trim().slice(0, 60),
            durationMinutes: clampNumber($("egDuration").value, 1, 180, 15),
            positiveMarks: clampNumber($("egPositive").value, 0, 20, 1),
            negativeMarks: clampNumber($("egNegative").value, 0, 20, 0),
            proctorMode: $("egProctor").value,
            questions: normalized,
            createdAt: new Date().toISOString()
        };
        state.tests.unshift(test);
        save();
        renderTests();
        toast(`${normalized.length} questions are ready.`);
        return test;
    }

    function renderTests() {
        const list = $("egTestList");
        $("egTestCount").textContent = `${state.tests.length} ${state.tests.length === 1 ? "test" : "tests"}`;
        if (!state.tests.length) {
            list.innerHTML = '<div class="eg-empty">No practice sets yet. Paste MCQs, read a PDF, or load a sample above.</div>';
            return;
        }
        list.innerHTML = state.tests.map((test) => `<article class="eg-test-card"><div class="eg-test-card-head"><span class="eg-chip">${escapeHtml(test.category)}</span><span class="eg-chip">${test.questions.length} questions</span></div><h3>${escapeHtml(test.title)}</h3><p>${test.durationMinutes} min · +${test.positiveMarks} / −${test.negativeMarks} marks · ${escapeHtml(test.proctorMode.replaceAll("_", " "))}</p><div class="eg-test-actions"><button class="eg-primary" data-start="${escapeHtml(test.id)}" type="button"><i class="fas fa-play"></i> Start test</button><button class="eg-delete" data-delete="${escapeHtml(test.id)}" type="button" aria-label="Delete ${escapeHtml(test.title)}"><i class="fas fa-trash"></i></button></div></article>`).join("");
        list.querySelectorAll("[data-start]").forEach((button) => button.addEventListener("click", () => startTest(button.dataset.start)));
        list.querySelectorAll("[data-delete]").forEach((button) => button.addEventListener("click", () => {
            state.tests = state.tests.filter((test) => test.id !== button.dataset.delete);
            save(); renderTests();
        }));
    }

    function startTest(id) {
        const test = state.tests.find((item) => item.id === id);
        if (!test) return;
        if (!test.questions?.length) return toast("This saved test is missing its questions.");
        state.activeTest = test;
        state.answers = {};
        state.marked = {};
        state.current = 0;
        state.seconds = test.durationMinutes * 60;
        state.awayCount = 0;
        state.warnedOnce = false;
        state.startedAt = Date.now();
        $("egExamTitle").textContent = test.title;
        $("egExamCategory").textContent = `${test.category} · ${test.questions.length} QUESTIONS`;
        renderQuestion();
        showView("exam");
        clearInterval(state.interval);
        state.interval = setInterval(() => {
            state.seconds -= 1;
            renderTimer();
            if (state.seconds <= 0) finishTest("Time expired");
        }, 1000);
    }

    function renderTimer() {
        const minutes = Math.floor(Math.max(0, state.seconds) / 60);
        const seconds = Math.max(0, state.seconds) % 60;
        $("egTimer").textContent = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
        $("egTimer").parentElement.classList.toggle("warning", state.seconds <= 60);
    }

    function renderQuestion() {
        const test = state.activeTest;
        if (!test) return;
        const question = test.questions[state.current];
        $("egQuestionNumber").textContent = `Question ${state.current + 1} of ${test.questions.length}`;
        $("egQuestionTopic").textContent = question.topic || "General";
        $("egQuestionTextNow").textContent = question.question;
        $("egOptions").innerHTML = question.options.map((option, index) => `<button class="eg-option ${state.answers[state.current] === index ? "selected" : ""}" type="button" data-answer="${index}"><span class="eg-option-letter">${LETTERS[index]}</span><span>${escapeHtml(option)}</span></button>`).join("");
        $("egOptions").querySelectorAll("[data-answer]").forEach((button) => button.addEventListener("click", () => {
            state.answers[state.current] = Number(button.dataset.answer);
            renderQuestion();
        }));
        $("egPrevious").disabled = state.current === 0;
        $("egNext").innerHTML = state.current === test.questions.length - 1 ? "Review <i class=\"fas fa-arrow-right\"></i>" : 'Next <i class="fas fa-arrow-right"></i>';
        const mark = $("egMark");
        mark.classList.toggle("active", Boolean(state.marked[state.current]));
        mark.innerHTML = `<i class="${state.marked[state.current] ? "fas" : "far"} fa-bookmark"></i> ${state.marked[state.current] ? "Marked" : "Mark for review"}`;
        const answered = Object.keys(state.answers).length;
        $("egAnsweredCount").textContent = `${answered} answered · ${test.questions.length - answered} left`;
        $("egPalette").innerHTML = test.questions.map((_, index) => `<button type="button" class="${state.answers[index] !== undefined ? "answered" : ""} ${state.marked[index] ? "marked" : ""} ${index === state.current ? "current" : ""}" data-question="${index}" aria-label="Question ${index + 1}${state.answers[index] !== undefined ? ", answered" : ", unanswered"}${state.marked[index] ? ", marked for review" : ""}">${index + 1}</button>`).join("");
        $("egPalette").querySelectorAll("[data-question]").forEach((button) => button.addEventListener("click", () => { state.current = Number(button.dataset.question); renderQuestion(); }));
        renderTimer();
    }

    function topicStats(test, answers) {
        const topics = new Map();
        test.questions.forEach((question, index) => {
            const name = question.topic || "General";
            const row = topics.get(name) || { topic: name, total: 0, correct: 0, answered: 0 };
            row.total += 1;
            if (answers[index] !== undefined) {
                row.answered += 1;
                if (answers[index] === question.correctAnswer) row.correct += 1;
            }
            topics.set(name, row);
        });
        return [...topics.values()].sort((a, b) => b.correct / b.total - a.correct / a.total || a.topic.localeCompare(b.topic));
    }

    function finishTest(reason = "Submitted") {
        if (!state.activeTest) return;
        clearInterval(state.interval);
        state.interval = null;
        const test = state.activeTest;
        let correct = 0;
        let wrong = 0;
        test.questions.forEach((question, index) => {
            if (state.answers[index] === undefined) return;
            if (state.answers[index] === question.correctAnswer) correct += 1;
            else wrong += 1;
        });
        const score = Math.max(0, correct * test.positiveMarks - wrong * test.negativeMarks);
        const maxScore = test.questions.length * test.positiveMarks;
        const attempted = correct + wrong;
        const violations = state.awayCount;
        const result = {
            id: `attempt-${Date.now()}`, testId: test.id, title: test.title, category: test.category,
            score, maxScore, correct, wrong, unanswered: test.questions.length - attempted,
            percentage: maxScore ? Math.round((score / maxScore) * 100) : 0,
            accuracy: attempted ? Math.round((correct / attempted) * 100) : 0,
            durationSeconds: Math.max(0, Math.round((Date.now() - state.startedAt) / 1000)),
            violations, reason, completedAt: new Date().toISOString(),
            topics: topicStats(test, state.answers),
            review: test.questions.map((question, index) => ({ ...question, selected: state.answers[index] ?? null }))
        };
        state.attempts.unshift(result);
        state.attempts = state.attempts.slice(0, 100);
        state.lastAttempt = result;
        save();
        state.activeTest = null;
        renderResult(result);
        showView("result");
    }

    function renderResult(result) {
        $("egResultTitle").textContent = result.title;
        $("egResultSubtitle").textContent = `${result.reason} · ${new Date(result.completedAt).toLocaleString()} · ${result.violations} focus alert${result.violations === 1 ? "" : "s"}`;
        $("egScoreGrid").innerHTML = [
            [result.score.toFixed(2).replace(/\.00$/, ""), `Score / ${result.maxScore.toFixed(2).replace(/\.00$/, "")}`],
            [`${result.percentage}%`, "Score percentage"],
            [`${result.correct} / ${result.review.length}`, "Correct answers"],
            [`${result.accuracy}%`, "Attempt accuracy"]
        ].map(([value, label]) => `<div class="eg-score-card"><strong>${escapeHtml(value)}</strong><span>${escapeHtml(label)}</span></div>`).join("");
        $("egTopicResults").innerHTML = result.topics.map((topic) => {
            const percent = topic.total ? Math.round(topic.correct / topic.total * 100) : 0;
            return `<div class="eg-topic-row"><div class="eg-topic-row-head"><span>${escapeHtml(topic.topic)}</span><span>${topic.correct}/${topic.total} · ${percent}%</span></div><div class="eg-progress"><i style="width:${percent}%"></i></div></div>`;
        }).join("") || '<p class="eg-help">No topic data available.</p>';
        $("egReviewList").innerHTML = result.review.map((question, index) => {
            const isCorrect = question.selected === question.correctAnswer;
            const answerText = question.selected === null ? "Not answered" : `Your answer: ${LETTERS[question.selected]} · ${question.options[question.selected]}`;
            return `<article class="eg-review-item"><strong>${index + 1}. ${escapeHtml(question.question)}</strong><p class="${isCorrect ? "eg-correct" : question.selected === null ? "" : "eg-wrong"}">${escapeHtml(answerText)}</p><p>Correct: ${LETTERS[question.correctAnswer]} · ${escapeHtml(question.options[question.correctAnswer])}</p>${question.explanation ? `<p>${escapeHtml(question.explanation)}</p>` : ""}</article>`;
        }).join("");
    }

    function renderHistory() {
        const list = $("egHistoryList");
        if (!state.attempts.length) { list.innerHTML = '<div class="eg-empty">Your completed practice tests will appear here.</div>'; return; }
        list.innerHTML = state.attempts.map((attempt) => `<article class="eg-history-card"><div><h3>${escapeHtml(attempt.title)}</h3><p>${escapeHtml(attempt.category)} · ${new Date(attempt.completedAt).toLocaleString()} · ${attempt.correct} correct · ${attempt.violations} focus alerts</p></div><div class="eg-history-score">${attempt.percentage}%<small>${attempt.score}/${attempt.maxScore}</small></div></article>`).join("");
    }

    function renderLeaderboard() {
        const list = $("egLeaderboardList");
        if (!state.attempts.length) { list.innerHTML = '<div class="eg-empty">Finish a practice test to create your personal leaderboard.</div>'; return; }
        const best = new Map();
        state.attempts.forEach((attempt) => {
            const existing = best.get(attempt.testId);
            if (!existing || attempt.percentage > existing.percentage || (attempt.percentage === existing.percentage && attempt.accuracy > existing.accuracy)) best.set(attempt.testId, attempt);
        });
        const rows = [...best.values()].sort((a, b) => b.percentage - a.percentage || b.accuracy - a.accuracy || a.durationSeconds - b.durationSeconds);
        list.innerHTML = rows.map((attempt, index) => `<article class="eg-history-card"><div><h3>#${index + 1} · ${escapeHtml(attempt.title)}</h3><p>${escapeHtml(attempt.category)} · best of ${state.attempts.filter((item) => item.testId === attempt.testId).length} attempt${state.attempts.filter((item) => item.testId === attempt.testId).length === 1 ? "" : "s"} · ${new Date(attempt.completedAt).toLocaleDateString()}</p></div><div class="eg-history-score">${attempt.percentage}%<small>${attempt.correct} correct · ${attempt.accuracy}% accuracy</small></div></article>`).join("");
    }

    function reportFocusLoss() {
        if (!state.activeTest) return;
        state.awayCount += 1;
        const mode = state.activeTest.proctorMode;
        $("egFocusState").innerHTML = `<i class="fas fa-triangle-exclamation"></i><span>Focus alert ${state.awayCount} recorded</span>`;
        if (mode === "strict") {
            toast("Focus left the test. The strict test is being submitted.");
            finishTest("Auto-submitted after focus loss");
        } else if (mode === "warning") {
            if (state.warnedOnce) {
                toast("A second focus alert was recorded. The test is being submitted.");
                finishTest("Auto-submitted after second focus loss");
            } else {
                state.warnedOnce = true;
                toast("Stay on the test page. One more focus alert will submit the test.");
            }
        } else {
            toast("Focus alert recorded.");
        }
    }

    async function loadPdf(file) {
        if (!file) return;
        if (file.size > 10 * 1024 * 1024) { error("PDF is larger than 10 MB."); return; }
        if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) { error("Choose a PDF file."); return; }
        $("egPdfLabel").textContent = `Reading ${file.name}…`;
        clearError();
        try {
            const pdfjs = await import("https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.mjs");
            pdfjs.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs";
            const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
            let text = "";
            for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
                const page = await pdf.getPage(pageNumber);
                const content = await page.getTextContent();
                let row = "";
                let previousY = null;
                for (const item of content.items) {
                    const value = String(item.str || "").trim();
                    if (!value) continue;
                    const y = Array.isArray(item.transform) ? Number(item.transform[5]) : null;
                    if (previousY !== null && Number.isFinite(y) && Math.abs(y - previousY) > 3) {
                        text += `${row.trim()}\n`;
                        row = "";
                    }
                    row += `${row ? " " : ""}${value}`;
                    if (Number.isFinite(y)) previousY = y;
                }
                text += `${row.trim()}\n`;
            }
            const questions = parseMcqs(text);
            state.pendingQuestions = questions;
            $("egTitle").value = file.name.replace(/\.pdf$/i, "").slice(0, 90) || "PDF practice test";
            $("egPdfLabel").textContent = `${questions.length} MCQs with answer keys found in ${file.name}.`;
            toast(`${questions.length} questions imported from the PDF.`);
        } catch (err) {
            state.pendingQuestions = null;
            $("egPdfLabel").textContent = file.name;
            error(err?.message || "This PDF could not be read. Try a text-based PDF with answer keys.");
        }
    }

    function downloadCsv() {
        const rows = [["Test", "Category", "Score", "Max score", "Percentage", "Accuracy", "Correct", "Wrong", "Unanswered", "Focus alerts", "Completed"]];
        state.attempts.forEach((item) => rows.push([item.title, item.category, item.score, item.maxScore, item.percentage, item.accuracy, item.correct, item.wrong, item.unanswered, item.violations, item.completedAt]));
        const csv = rows.map((row) => row.map((cell) => `"${String(cell ?? "").replaceAll('"', '""')}"`).join(",")).join("\r\n");
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
        link.download = "engilearn-practice-history.csv";
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    }

    function bindEvents() {
        document.querySelectorAll(".eg-nav").forEach((button) => button.addEventListener("click", () => showView(button.dataset.view)));
        document.querySelectorAll(".eg-source-tab").forEach((button) => button.addEventListener("click", () => setSource(button.dataset.source)));
        document.querySelectorAll(".eg-sample-card").forEach((button) => button.addEventListener("click", () => {
            const sample = sampleSets[button.dataset.sample];
            if (!sample) return;
            document.querySelectorAll(".eg-sample-card").forEach((item) => item.classList.toggle("selected", item === button));
            state.pendingQuestions = sample.questions.map(([question, options, correctAnswer, topic]) => ({ question, options, correctAnswer, topic }));
            $("egTitle").value = sample.title;
            $("egCategory").value = sample.category;
            $("egSampleStatus").textContent = `${sample.questions.length} sample questions loaded. Adjust settings and prepare your test.`;
            clearError();
        }));
        $("egPdfFile").addEventListener("change", (event) => loadPdf(event.target.files?.[0]));
        $("egPrepare").addEventListener("click", () => {
            try {
                clearError();
                let questions = state.pendingQuestions;
                if (state.source === "paste") questions = parseMcqs($("egQuestionText").value);
                if (state.source === "pdf" && !questions) throw new Error("Choose a text-based MCQ PDF first.");
                if (state.source === "sample" && !questions) throw new Error("Choose a sample set first.");
                createTest(questions);
                state.pendingQuestions = null;
                $("egQuestionText").value = "";
                $("egPdfFile").value = "";
                $("egPdfLabel").textContent = "PDF up to 10 MB. Text based PDFs work best.";
                document.querySelectorAll(".eg-sample-card").forEach((item) => item.classList.remove("selected"));
            } catch (err) { error(err?.message || "Could not prepare the test."); }
        });
        $("egPrevious").addEventListener("click", () => { if (state.current > 0) { state.current -= 1; renderQuestion(); } });
        $("egNext").addEventListener("click", () => {
            if (state.current < state.activeTest.questions.length - 1) { state.current += 1; renderQuestion(); }
            else toast("Review the question palette, then submit when ready.");
        });
        $("egMark").addEventListener("click", () => { state.marked[state.current] = !state.marked[state.current]; renderQuestion(); });
        $("egSubmit").addEventListener("click", () => {
            const unanswered = state.activeTest.questions.length - Object.keys(state.answers).length;
            if (unanswered && !window.confirm(`You still have ${unanswered} unanswered question${unanswered === 1 ? "" : "s"}. Submit this test?`)) return;
            finishTest("Submitted by student");
        });
        $("egBackToPractice").addEventListener("click", () => showView("practice"));
        $("egPrint").addEventListener("click", () => window.print());
        $("egExportHistory").addEventListener("click", downloadCsv);
        $("egFullscreen").addEventListener("click", async () => {
            try { if (!document.fullscreenElement) await document.documentElement.requestFullscreen(); else await document.exitFullscreen(); }
            catch { toast("Fullscreen is not available in this browser."); }
        });
        $("egTheme").addEventListener("click", () => {
            const next = document.body.dataset.theme === "dark" ? "light" : "dark";
            document.documentElement.dataset.theme = next;
            document.body.dataset.theme = next;
            localStorage.setItem("engilearn_color_mode", next);
            localStorage.setItem("theme", next);
            $("egTheme").innerHTML = `<i class="fas fa-${next === "dark" ? "sun" : "moon"}"></i>`;
        });
        document.addEventListener("visibilitychange", () => { if (document.hidden) reportFocusLoss(); });
        window.addEventListener("blur", () => { if (!document.hidden) reportFocusLoss(); });
        document.addEventListener("keydown", (event) => {
            if (!state.activeTest || event.altKey || event.ctrlKey || event.metaKey) return;
            if (/^[1-5]$/.test(event.key)) {
                const q = state.activeTest.questions[state.current];
                const option = Number(event.key) - 1;
                if (option < q.options.length) { state.answers[state.current] = option; renderQuestion(); }
            } else if (event.key === "ArrowRight" && state.current < state.activeTest.questions.length - 1) { state.current += 1; renderQuestion(); }
            else if (event.key === "ArrowLeft" && state.current > 0) { state.current -= 1; renderQuestion(); }
        });
    }

    function init() {
        const saved = getSaved();
        state.tests = Array.isArray(saved.tests) ? saved.tests : [];
        state.attempts = Array.isArray(saved.attempts) ? saved.attempts : [];
        const theme = localStorage.getItem("engilearn_color_mode") || localStorage.getItem("theme") || "light";
        document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
        document.body.dataset.theme = theme === "dark" ? "dark" : "light";
        $("egTheme").innerHTML = `<i class="fas fa-${theme === "dark" ? "sun" : "moon"}"></i>`;
        renderTests();
        bindEvents();
    }

    init();
})();
