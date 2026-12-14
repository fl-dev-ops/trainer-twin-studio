"""Answers the learner gives on screen (multiple choice, code, whiteboard), as the messages the brain knows."""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
from typing import Any

from calls.settings import CallSettings

SUBMISSION_PREFIX = "__TRAINERTWIN_"
MCQ_SUBMISSION_PREFIX = "__TRAINERTWIN_MCQ_SUBMISSION__:"
CODE_SUBMISSION_PREFIX = "__TRAINERTWIN_CODE_SUBMISSION__:"
WHITEBOARD_SUBMISSION_PREFIX = "__TRAINERTWIN_WHITEBOARD_SUBMISSION__:"
MAX_CODE_CHARACTERS = 20_000
MAX_CODE_PARTS = 10
MAX_UNFINISHED_CODE = 20
WHITEBOARD_MAX_AGE_MS = 10 * 60 * 1000


def _text(data: dict[str, Any], name: str) -> str:
    return str(data.get(name) or "").strip()


def _whole(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _packed(data: dict[str, Any]) -> str:
    return json.dumps(data, separators=(",", ":"))


def multiple_choice(data: dict[str, Any]) -> str | None:
    question, option, text = _text(data, "questionId"), _text(data, "optionId"), _text(data, "optionText")
    if data.get("submitted") is not True or not (question and option and text) or len(text) > 2_000:
        return None
    return MCQ_SUBMISSION_PREFIX + _packed({"questionId": question, "optionId": option, "optionText": text})


class CodeParts:
    """Code arrives in parts, because one browser message is small."""

    def __init__(self) -> None:
        self._waiting: dict[str, dict[str, Any]] = {}

    def add(self, data: dict[str, Any]) -> str | None:
        """The whole answer once its last part is here."""
        submission, question = _text(data, "submissionId"), _text(data, "questionId")
        index, total, chunk = data.get("index"), data.get("total"), data.get("chunk")
        if not submission or not _whole(index) or not _whole(total) or not isinstance(chunk, str):
            return None
        if not 1 <= total <= MAX_CODE_PARTS or not 0 <= index < total:
            return None
        if submission not in self._waiting and len(self._waiting) >= MAX_UNFINISHED_CODE:
            return None
        answer = self._waiting.setdefault(
            submission, {"question": question, "language": (_text(data, "language") or "text")[:40], "total": total, "parts": {}}
        )
        if answer["total"] != total or answer["question"] != question:
            del self._waiting[submission]
            return None
        answer["parts"][index] = chunk
        if len(answer["parts"]) < total:
            return None
        del self._waiting[submission]
        code = "".join(answer["parts"][part] for part in range(total))
        if len(code) > MAX_CODE_CHARACTERS:
            return None
        return CODE_SUBMISSION_PREFIX + _packed({"questionId": question, "language": answer["language"], "code": code})


class Whiteboards:
    """The web assesses a drawing and signs the result; the browser only carries it here."""

    def __init__(self, settings: CallSettings) -> None:
        self._settings = settings
        self._used: set[str] = set()

    def check(self, data: dict[str, Any]) -> tuple[str | None, dict[str, Any] | None]:
        """(message for the brain, reply for the page). Both empty when there is nothing to answer."""
        payload, signature = data.get("payload"), data.get("signature")
        if not isinstance(payload, str) or not isinstance(signature, str):
            return None, None
        try:
            result = json.loads(payload)
        except ValueError:
            return None, None
        if not isinstance(result, dict):
            return None, None
        accepted = self._genuine(payload, signature) and self._for_this_call(result)
        if accepted:
            self._used.add(signature)
        reply = {
            "type": "whiteboard_answer_status",
            "questionId": _text(result, "questionId"),
            "revision": result["revision"] if _whole(result.get("revision")) else 0,
            "status": "accepted" if accepted else "rejected",
        }
        if not accepted:
            reply["message"] = "The whiteboard assessment could not be verified."
        return (WHITEBOARD_SUBMISSION_PREFIX + payload if accepted else None), reply

    def _genuine(self, payload: str, signature: str) -> bool:
        secret = os.getenv("WHITEBOARD_EVALUATION_SIGNING_SECRET", "").strip()
        if not secret or signature in self._used:
            return False
        expected = hmac.new(secret.encode(), payload.encode(), hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected.encode(), signature.encode())

    def _for_this_call(self, result: dict[str, Any]) -> bool:
        at = result.get("evaluatedAt")
        return bool(
            result.get("version") == 1
            and result.get("evaluationStatus") == "completed"
            and result.get("roomName") == self._settings.session_id
            and result.get("participantIdentity") == self._settings.participant_identity
            and _text(result, "questionId")
            and _whole(result.get("revision"))
            and _whole(at)
            and abs(time.time() * 1000 - at) <= WHITEBOARD_MAX_AGE_MS
        )
