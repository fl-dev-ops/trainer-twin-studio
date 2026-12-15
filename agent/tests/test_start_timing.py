from calls.start_timing import StartTiming


def test_a_held_opening_counts_from_its_release_and_the_click_comes_from_the_page():
    timing = StartTiming()
    timing.connected(10.0, held=True)  # the network connection
    timing.page_said({"clickToConnectedMs": 2300}, 11.5)  # the page is connected once the agent is ready: later
    timing.released(15.0)  # after the page's countdown or intro
    assert timing.first_word(16.25) == {
        "connectedToFirstWordMs": 6250, "releaseToFirstWordMs": 1250, "clickToConnectedMs": 2300, "clickToFirstWordMs": 7050,
    }
    assert timing.first_word(30.0) is None  # only the first word counts


def test_no_hold_counts_from_connecting_and_a_page_without_timing_still_gets_the_agents_part():
    timing = StartTiming()
    timing.connected(1.0, held=False)
    timing.connected(5.0, held=False)  # a rejoin is not a new start
    for bad in ({"clickToConnectedMs": -1}, {"clickToConnectedMs": True}, {"clickToConnectedMs": "9"}, {"clickToConnectedMs": 1e9}):
        timing.page_said(bad, 2.0)
    assert timing.first_word(3.5) == {"connectedToFirstWordMs": 2500, "releaseToFirstWordMs": 2500}


def test_nothing_is_reported_before_a_page_connected():
    assert StartTiming().first_word(1.0) is None
