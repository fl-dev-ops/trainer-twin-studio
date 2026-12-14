import gc
import os

# The worker loads .env at import time. Keep personal provider settings out of pytest.
os.environ["PYTHON_DOTENV_DISABLED"] = "1"
for key in ("LANGFUSE_BASE_URL", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY"):
    os.environ.pop(key, None)


def pytest_collection_finish():
    """Pipecat and LiveKit loaded together make one garbage-collection pass longer than the 40 ms deadline some tests
    use. Set the imported modules aside so a pass only looks at what the tests create."""
    gc.collect()
    gc.freeze()
