from uuid import uuid4


class MentorError(Exception):
    def __init__(self, code: str, message: str, status: int = 409, **details):
        super().__init__(message)
        self.code = code
        self.status = status
        self.details = details

    def response(self) -> dict:
        return {
            "code": self.code,
            "message": str(self),
            "requestId": uuid4().hex,
            **self.details,
        }
